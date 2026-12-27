/**
 * Lo que ve quien atiende en su WhatsApp (Eduardo, 27-12-2026): el ✅ en su mensaje cuando
 * su respuesta sale, el aviso cuando no, y «Finalizar chat» con su despedida.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/brandmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/brandmail')>()),
  sendBrandMail: async () => ({ ok: true as const }),
  notifyAdmin: async () => undefined,
}));

import { createWorkspaceRow, guardarCaptacionOportunidad, initDb, negocioAll, negocioRun } from '../src/db';
import { DESPEDIDA, cerrarConversacion, derivar, finalizarDesdeWhatsapp, getConversacion, marcarSalida, registrarEntrada, responderACliente, tomarSalida } from '../src/whatsapp';
import { AJUSTES_POR_DEFECTO, guardarAjustesWhatsapp } from '../src/whatsappavisos';
import { mensaje } from '../src/whatsappformato';

const ADMIN = '34699000111';
const CLIENTE = '34600112233';
const MIN = 60_000;
const HORA = 60 * MIN;
const T0 = Date.parse('2027-01-12T11:00:00Z');

let n = 0;
const escribe = (waId: string, texto: string, ahora = T0) => registrarEntrada({ waId, wamid: `wamid.f${++n}`, tipo: 'texto', texto }, ahora);
type Fila = { id: string; tipo: string; texto: string; pie: string | null; estado: string };
const cola = (tipo: string) => negocioAll<Fila>('SELECT id, tipo, texto, pie, estado FROM whatsapp_salida WHERE tipo = ? ORDER BY rowid', tipo);
const avisos = () => cola('aviso_admin');
const toma = (ahora: number, waId = CLIENTE) => tomarSalida(50, ahora, true).find((x) => x.waId === waId)!;

/** Un cliente con cuenta que espera a una persona. */
function espera(texto = 'Quiero cambiar el horario') {
  escribe(CLIENTE, texto);
  derivar(CLIENTE, 'Pide una persona', T0);
  return negocioAll<{ id: string }>('SELECT id FROM whatsapp_conversations WHERE wa_id = ?', CLIENTE)[0].id;
}

beforeAll(() => {
  initDb();
  const ws = createWorkspaceRow('Panadería *Ruiz*', { billing_email: 'hola@ruiz.test' });
  negocioRun("INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES ('wan_f', ?, ?, 'correo', 0, 0)", ws.id, CLIENTE);
});
beforeEach(() => {
  for (const t of ['whatsapp_salida', 'whatsapp_messages', 'whatsapp_conversations', 'whatsapp_avisos', 'captacion_oportunidades', 'captacion_bajas']) negocioRun(`DELETE FROM ${t}`);
  guardarAjustesWhatsapp({ ...AJUSTES_POR_DEFECTO, activo: true, adminNumber: ADMIN });
});

it('un mensaje: título, un dato por línea sin los vacíos y un hueco entre bloques', () => {
  expect(mensaje('*Título*', [['Uno', '1'], ['Dos', null], ['Tres', '3']], 'Final.', '')).toBe('*Título*\n\n*Uno:* 1\n*Tres:* 3\n\nFinal.');
  expect(mensaje('*Título*', [], 'Final.')).toBe('*Título*\n\nFinal.');
});

describe('el aviso de un mensaje', () => {
  it('dice quién escribe, separa su mensaje y deja la nota para el pie', () => {
    espera();
    escribe(CLIENTE, 'Los sábados, de 9 a 14', T0 + MIN);
    const a = avisos().at(-1)!;
    expect(a.texto).toMatch(/^💬 \*Panadería Ruiz\* \(NB-\w{4}\)\n\nLos sábados, de 9 a 14$/);
    expect(a.pie).toBe('Responde citando este mensaje.');
    // Los avisos salen mientras su chat está abierto.
    escribe(ADMIN, 'Hola');
    expect(tomarSalida(50, T0 + MIN, true).find((x) => x.id === a.id)).toMatchObject({ pie: 'Responde citando este mensaje.', botones: [{ titulo: 'Finalizar chat' }] });
  });

  it('un cliente no puede escribir en negrita una línea que parezca nuestra', () => {
    espera();
    escribe(CLIENTE, 'Son 3*2 fotos\n\n*Motivo:* pago recibido', T0 + MIN);
    expect(avisos().at(-1)!.texto).toMatch(/\n\nSon 3∗2 fotos\n\n∗Motivo:∗ pago recibido$/);
  });

  it('cabe en un mensaje con botones aunque el cliente escriba mucho, y dice dónde está entero', () => {
    espera('a'.repeat(4000));
    for (let i = 0; i < 25; i++) escribe(CLIENTE, 'b'.repeat(4000), T0 + i);
    for (const a of avisos()) expect(a.texto.length).toBeLessThanOrEqual(1024);
    expect(avisos()[1].texto).toContain('_El mensaje completo se encuentra en la bandeja de WhatsApp de Skyway._');
  });
});

describe('el ✅ en el mensaje de quien contesta', () => {
  it('sale con la respuesta; contestada desde la bandeja, no hay mensaje al que ponérselo', () => {
    const id = espera();
    responderACliente(id, 'Hecho', T0, 'wamid.mio');
    expect(toma(T0)).toMatchObject({ texto: '*Equipo de Nubimio:*\nHecho', reaccion: { waId: ADMIN, wamid: 'wamid.mio' } });
    responderACliente(id, 'Y esto también', T0 + 1);
    expect(toma(T0 + 1)).not.toHaveProperty('reaccion');
  });

  it('si WhatsApp no la admite, lo sabe la primera vez y al final, nunca en cada intento', () => {
    const id = espera();
    const antes = avisos().length;
    responderACliente(id, 'Hecho', T0, 'wamid.mio');
    const titulos = [];
    for (let i = 0; i < 3; i++) {
      const m = toma(T0 + i * HORA);
      marcarSalida(m.id, { estado: 'fallido', envioId: m.envioId, error: 'rechazo_meta' }, T0 + i * HORA);
      titulos.push(avisos().length - antes);
    }
    expect(titulos).toEqual([1, 1, 2]);
    expect(avisos().at(-2)!.texto).toMatch(/^⚠️ \*Respuesta pendiente de envío\*\n\n\*Para:\* .+\n\*Tu mensaje:\* «Hecho»/);
    expect(avisos().at(-1)!.texto).toMatch(/^⚠️ \*Respuesta no entregada\*/);
  });

  it('sin saber si ha salido, se dice; también si el bot se detiene a mitad', () => {
    const id = espera();
    responderACliente(id, 'Uno', T0, 'wamid.uno');
    const m = toma(T0);
    marcarSalida(m.id, { estado: 'incierto', envioId: m.envioId }, T0);
    expect(avisos().at(-1)!.texto).toMatch(/^⚠️ \*Respuesta sin confirmar\*/);
    responderACliente(id, 'Dos', T0, 'wamid.dos');
    toma(T0);
    tomarSalida(50, T0 + HORA, true);
    expect(avisos().at(-1)!.texto).toContain('«Dos»');
    expect(avisos().filter((a) => a.texto.includes('Respuesta sin confirmar'))).toHaveLength(2);
  });

  it('si la confirmación llega tarde pero ha salido, no se dice que se desconoce', () => {
    const id = espera();
    responderACliente(id, 'Hecho', T0, 'wamid.mio');
    const m = toma(T0);
    expect(marcarSalida(m.id, { estado: 'enviado', envioId: m.envioId, wamid: 'wamid.sale' }, T0 + HORA)).toBe(true);
    expect(avisos().some((a) => a.texto.includes('sin confirmar'))).toBe(false);
  });
});

describe('finalizar el chat', () => {
  it('vuelve al asistente y se despide del cliente, una sola vez', () => {
    const id = espera();
    expect(finalizarDesdeWhatsapp(id, T0 + MIN)).toMatchObject({ conv: { estado: 'bot' }, despedida: true });
    expect(finalizarDesdeWhatsapp(id, T0 + MIN)).toMatchObject({ despedida: false, motivo: 'ya_finalizada' });
    expect(cola('despedida')).toHaveLength(1);
    const m = toma(T0 + MIN);
    expect(m.texto).toBe(DESPEDIDA);
    marcarSalida(m.id, { estado: 'enviado', envioId: m.envioId, wamid: 'wamid.adios' }, T0 + MIN);
    expect(negocioAll('SELECT autor, texto FROM whatsapp_messages WHERE wamid = ?', 'wamid.adios')).toEqual([{ autor: 'sistema', texto: DESPEDIDA }]);
    expect(getConversacion(id)!.estado).toBe('bot');
  });

  it('desde la bandeja no envía nada: allí se decide aparte', () => {
    cerrarConversacion(espera(), 'bot', T0);
    expect(cola('despedida')).toHaveLength(0);
  });

  it('no se despide pasadas 24 horas, de quien ha dicho que no se le escriba ni de un negocio con propuesta', () => {
    expect(finalizarDesdeWhatsapp(espera(), T0 + 25 * HORA)).toMatchObject({ conv: { estado: 'bot' }, despedida: false, motivo: 'ventana' });

    const id = espera();
    escribe(CLIENTE, 'No me escribáis más', T0 + MIN);
    negocioRun("UPDATE whatsapp_conversations SET estado = 'persona' WHERE id = ?", id);
    expect(finalizarDesdeWhatsapp(id, T0 + 2 * MIN)).toMatchObject({ despedida: false, motivo: 'no_escribir' });

    guardarCaptacionOportunidad({ slug: 'lopez', id_fuente: null, nombre: 'Bar López', estado: 'presentada', datos: JSON.stringify({ telefono: '600445566', correo: 'hola@lopez.test' }) });
    const negocio = escribe('34600445566', '¿Cuánto cuesta?').conversacion.id;
    expect(finalizarDesdeWhatsapp(negocio, T0 + MIN)).toMatchObject({ conv: { estado: 'cerrada' }, despedida: false, motivo: 'negocio' });
    expect(cola('despedida')).toHaveLength(0);
  });

  it('no sale si el cliente ha vuelto a escribir ni si ha pasado un rato', () => {
    const id = espera();
    finalizarDesdeWhatsapp(id, T0 + MIN);
    escribe(CLIENTE, 'Una cosa más', T0 + 2 * MIN);
    expect(toma(T0 + 2 * MIN)?.texto).not.toBe(DESPEDIDA);
    derivar(CLIENTE, 'Pide una persona', T0 + 3 * MIN);
    finalizarDesdeWhatsapp(id, T0 + 4 * MIN);
    expect(tomarSalida(50, T0 + 15 * MIN, true).some((x) => x.texto === DESPEDIDA)).toBe(false);
    expect(cola('despedida').map((x) => x.estado)).toEqual(['fallido', 'fallido']);
  });
});
