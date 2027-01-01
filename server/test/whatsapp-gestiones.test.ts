/**
 * Lo que un cliente consulta y solicita por WhatsApp además de sus facturas y su
 * correo (`whatsappgestiones.ts`): cuotas, tienda, si su web responde, y las
 * solicitudes de soporte, de cambios de la tienda y de baja. Y lo que pasa con el
 * número cuando cambia el teléfono de la cuenta o cuando quien escribe no es cliente.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; paragraphs: string[]; kind?: string; details?: { label: string; value: string }[] }[] }));
vi.mock('../src/brandmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/brandmail')>()),
  sendBrandMail: async (m: (typeof correo.enviados)[number]) => {
    correo.enviados.push(m);
    return { ok: true as const };
  },
  notifyAdmin: async () => undefined,
}));

import { savePortalSettings } from '../src/brandmail';
import { bajaDeCuentaPedida, dadaDeBaja } from '../src/cuotavigente';
import { DECLARACION_CAMBIO } from '../src/declaracioncambio';
import {
  closeDb,
  createProduct,
  createProject,
  createService,
  createSubscription,
  createUser,
  createWorkspaceRow,
  deleteWorkspace,
  getWorkspace,
  initDb,
  listPendingCharges,
  negocioAll,
  negocioGet,
  negocioRun,
  setEnv,
  setServiceStopped,
  updateProduct,
  updateWorkspace,
} from '../src/db';
import type { WorkspaceRow } from '../src/types';
import { mesDe, resumenMinutos } from '../src/minutoscuenta';
import { registrarMinutos } from '../src/minutostrabajo';
import { createQuote } from '../src/quotes';
import { hashPassword } from '../src/util';
import { IA_SIN_CUENTA_AL_DIA, IA_SIN_CUENTA_POR_NUMERO, SOLICITUDES_POR_CUENTA_Y_DIA, confirmarAccion, cuentaDeNumero, numerosDeCuenta, proponerAccion, purgarWhatsapp, quitarNumero, registrarEntrada, usarIa, verificarNumero, whatsappTick } from '../src/whatsapp';
import { AJUSTES_POR_DEFECTO, encolarSalida, guardarAjustesWhatsapp } from '../src/whatsappavisos';
import { ESTADOS_WEB_POR_HORA, TEXTO_BAJA, estadoDeWebs, gestionDeCuenta, usarSondaDePrueba } from '../src/whatsappgestiones';
import { historialDe } from '../src/whatsappservicios';
import { mensajesDeParte, partesDeCuenta, suprimirConversaciones } from '../src/whatsapptramos';

const DIA = 86_400_000;
const CORREO = 'maria@ruiz.test';
let n = 0;
let tienda = '';
let modulo = '';
let gestion = '';

/** Una cuenta con su titular, su número vinculado y las cuotas de esos productos. */
function cuenta(o: { productos?: string[]; titular?: boolean } = {}): { ws: WorkspaceRow; wa: string } {
  n++;
  const wa = `346001${String(n).padStart(5, '0')}`;
  const ws = createWorkspaceRow(`Cuenta ${n}`, { billing_email: CORREO });
  updateWorkspace(ws.id, { contact_phone: `+${wa}`, contact_name: 'María' });
  if (o.titular !== false) createUser(`titular${n}@ruiz.test`, hashPassword('secreto123'), 'owner', ws.id);
  for (const p of o.productos ?? []) {
    createSubscription({ workspace_id: ws.id, product_id: p, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: Date.now(), cancelled_at: null });
  }
  negocioRun("INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES (?, ?, ?, 'telefono', 1, 1)", `wan_${n}`, ws.id, wa);
  return { ws: getWorkspace(ws.id)!, wa };
}
const escribe = (waId: string, texto: string, ahora = Date.now()) => registrarEntrada({ waId, wamid: `wamid.g${++n}`, tipo: 'texto', texto }, ahora);
const solicitudes = (ws: WorkspaceRow) => negocioAll<{ id: string; numero: string; kind: string; subject: string | null; message: string; meta: string; external_id: string }>('SELECT * FROM requests WHERE workspace_id = ? ORDER BY rowid', ws.id);
const codigoDe = (p: Promise<unknown>) => p.then(() => 'sin error', (e: { code?: string }) => e.code);

beforeAll(() => {
  initDb();
  savePortalSettings({ supportEmail: 'hola@nubimio.test' });
  const producto = (name: string, servicio: string, cents: number, unico = false) => {
    const p = createProduct({ name, category: 'web', billing_model: unico ? 'flat_one_off' : 'subscription', ...(unico ? {} : { interval: 'monthly' as const }), price_cents: cents, tax_rate: 21, currency: 'EUR' });
    updateProduct(p.id, { service_group: servicio });
    return p.id;
  };
  tienda = producto('Tienda online, cuota', 'Tienda online', 1990);
  gestion = producto('Gestión de tienda, cuota', 'Gestión de tienda', 8990);
  modulo = producto('Módulo de tienda, cuota', 'Módulo de tienda', 2999);
  producto('Cambio adicional', 'Gestión de tienda', 599, true);
  guardarAjustesWhatsapp({ ...AJUSTES_POR_DEFECTO, activo: true, topeAccionesDiario: 1000 });
});
beforeEach(() => {
  correo.enviados = [];
});

describe('lo que se consulta', () => {
  it('las cuotas en vigor, la tienda y si la baja está solicitada', () => {
    const { ws } = cuenta({ productos: [tienda] });
    expect(gestionDeCuenta(ws)).toMatchObject({
      cuotas: [{ nombre: 'Tienda online, cuota', cantidad: 1, precioCents: 1990, periodo: 'mes', pausada: false }],
      cobrosPrevistos: [],
      tienda: { gestionContratada: false, cambios: { incluidos: 5, usados: 0, quedan: 5 }, gestionMensualCents: 8990 },
      traslados: [],
      finContrato: null,
      bajaSolicitada: false,
    });
    negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled' WHERE workspace_id = ?", ws.id);
    expect(gestionDeCuenta(ws)).toMatchObject({ cuotas: [], tienda: null });
  });

  it('si responden sus webs: solo las suyas, sin repetir «www», y con un tope por hora', async () => {
    const { ws } = cuenta();
    const ajena = cuenta();
    const servicio = (w: WorkspaceRow, nombre: string, domains: string[]) => createService(createProject(nombre, nombre, null, w.id).id, nombre, nombre, 'git', { domains } as never);
    servicio(ws, 'web-uno', ['ruiz.test', 'www.ruiz.test']);
    const parada = servicio(ws, 'web-dos', ['www.sola.test']);
    servicio(ajena.ws, 'web-ajena', ['ajena.test']);
    setServiceStopped(parada.id, true);
    const pedidos: string[] = [];
    usarSondaDePrueba(async (host) => {
      pedidos.push(host);
      return { estado: 'ok', detalle: 'Un detalle técnico.' };
    });
    const primera = await estadoDeWebs(ws);
    expect(primera.webs).toHaveLength(2);
    expect(primera.webs).toEqual(expect.arrayContaining([{ dominio: 'ruiz.test', estado: 'responde' }, { dominio: 'www.sola.test', estado: 'no_responde' }]));
    // Una detenida no se comprueba, y nunca se pide la de otra cuenta.
    expect(pedidos).toEqual(['ruiz.test']);
    usarSondaDePrueba(async () => ({ estado: 'mal', detalle: 'Ha respondido con un error 500.' }));
    expect(JSON.stringify(await estadoDeWebs(ws))).not.toContain('500');
    usarSondaDePrueba(async () => ({ estado: 'desconocido', detalle: '' }));
    expect((await estadoDeWebs(ws)).webs).toContainEqual({ dominio: 'ruiz.test', estado: 'sin_comprobar' });
    for (let i = 3; i < ESTADOS_WEB_POR_HORA; i++) await estadoDeWebs(ws);
    expect(await codigoDe(estadoDeWebs(ws))).toBe('tope_estado_web');
    expect((await estadoDeWebs(ajena.ws)).webs).toHaveLength(1);
    expect(await estadoDeWebs(cuenta().ws)).toEqual({ webs: [] });
  });
});

describe('lo que se solicita', () => {
  it('soporte: se confirma con un botón, llega como solicitud y el titular recibe un correo', async () => {
    const { ws, wa } = cuenta();
    const p = await proponerAccion(wa, 'soporte', { texto: 'No recibo correos desde ayer. Mi DNI es 12345678Z' });
    expect(p.resumen).toMatch(/^\*Enviar una consulta\*\n\nEnviaré este mensaje al equipo de Nubimio:\n\n«No recibo correos desde ayer\./);
    expect(p.resumen).not.toContain('12345678Z');
    expect(solicitudes(ws)).toHaveLength(0);
    const { resultado } = await confirmarAccion(p.id, wa);
    const [s] = solicitudes(ws);
    expect(s).toMatchObject({ kind: 'support', subject: 'Consulta por WhatsApp' });
    expect(s.message).not.toContain('12345678Z');
    expect(resultado).toMatchObject({ resultado: 'hecho', texto: `*Consulta recibida*\n\n*Número:* ${s.numero}\n\n¡Gracias! El equipo de Nubimio la revisará y te responderá por correo.` });
    expect(correo.enviados).toHaveLength(1);
    expect(correo.enviados[0]).toMatchObject({ to: CORREO, kind: 'request_whatsapp', subject: `Hemos recibido tu solicitud ${s.numero}` });
    // Lo que ha escrito no va en el correo.
    expect(JSON.stringify(correo.enviados[0])).not.toContain('No recibo correos');
    expect(await codigoDe(confirmarAccion(p.id, wa))).toBe('accion_caducada');
  });

  it('tienda: sin tienda o sin la gestión, no se envía y se dice qué hacer', async () => {
    expect(await codigoDe(proponerAccion(cuenta().wa, 'cambio_tienda', { texto: 'Camiseta azul, 19,90 €' }))).toBe('sin_tienda');
    const propia = proponerAccion(cuenta({ productos: [modulo] }).wa, 'cambio_tienda', { texto: 'Camiseta azul, 19,90 €' });
    await expect(propia).rejects.toMatchObject({ code: 'tienda_sin_gestion', message: expect.stringContaining('Mi tienda') });
  });

  it('tienda: ante varios WordPress no ofrece un panel ambiguo, pero registra el cambio para revisión', async () => {
    const { ws, wa } = cuenta({ productos: [tienda, gestion] });
    for (const nombre of ['tienda', 'otro-wordpress']) {
      const p = createProject(nombre, `${nombre}-${n}`, null, ws.id);
      const s = createService(p.id, nombre, nombre, 'image', { image: 'x', domains: [`${nombre}.cliente.test`] } as never);
      setEnv(s.id, { WORDPRESS_DB_HOST: 'base' });
    }
    const p = await proponerAccion(wa, 'cambio_tienda', { texto: 'Camiseta azul, 19,90 €' });
    const { resultado } = await confirmarAccion(p.id, wa);
    expect(resultado).toMatchObject({ resultado: 'hecho', texto: expect.stringContaining('los revisará') });
    expect(solicitudes(ws)).toHaveLength(1);
    expect(gestionDeCuenta(ws).tienda).toMatchObject({ panel: null, gestionContratada: true, cambios: { incluidos: 30, usados: 1, quedan: 29 } });
  });

  it('tienda: los cambios incluidos no cuestan, y los de más se aceptan con su precio', async () => {
    const { ws, wa } = cuenta({ productos: [tienda, gestion] });
    const p = await proponerAccion(wa, 'cambio_tienda', { texto: 'Camiseta azul, 19,90 €\nCamiseta roja, 21 €' });
    expect(p.resumen).toContain('Estos 2 cambios están incluidos en tu contrato.');
    expect(p.resumen.endsWith(DECLARACION_CAMBIO.texto)).toBe(true);
    await confirmarAccion(p.id, wa);
    expect(solicitudes(ws)[0]).toMatchObject({ kind: 'change', subject: 'Cambios en la tienda' });
    expect(negocioGet('SELECT tienda_cambios AS n, tienda_extra AS extra FROM requests WHERE workspace_id = ?', ws.id)).toEqual({ n: 2, extra: 0 });
    expect(negocioGet('SELECT canal, numero FROM declaraciones_contenidos WHERE workspace_id = ?', ws.id)).toEqual({ canal: 'whatsapp', numero: wa });
    // Lo que diga el bot sobre el precio no vale: lo pone Skyway.
    const treinta = Array.from({ length: 30 }, (_, i) => `Producto ${i + 1}, 5 €`).join('\n');
    const dos = await proponerAccion(wa, 'cambio_tienda', { texto: treinta, aceptado: { extra: 0, extraCents: 0 } });
    expect(dos.resumen).toMatch(/2 cambios superan los incluidos este mes: cada uno cuesta 5,99\s€, más IVA\. Tu próxima factura incluirá los cambios adicionales\./);
    // Entre el resumen y el botón se han gastado más: no se cobra otra cosa.
    negocioRun('UPDATE requests SET tienda_cambios = 10 WHERE workspace_id = ?', ws.id);
    const cambiada = await confirmarAccion(dos.id, wa);
    expect(cambiada.resultado).toMatchObject({ resultado: 'no_disponible', texto: expect.stringContaining('han variado') });
    expect(solicitudes(ws)).toHaveLength(1);
    negocioRun('UPDATE requests SET tienda_cambios = 2 WHERE workspace_id = ?', ws.id);
    await confirmarAccion((await proponerAccion(wa, 'cambio_tienda', { texto: treinta })).id, wa);
    expect(negocioGet('SELECT tienda_cambios AS n, tienda_extra AS extra FROM requests WHERE workspace_id = ? ORDER BY rowid DESC', ws.id)).toEqual({ n: 30, extra: 2 });
    // El correo al titular dice lo que cuesta, y solo si cuesta algo.
    expect(correo.enviados.map((m) => m.details!.find((d) => d.label === 'Importe')?.value.replace(/\s/g, ' '))).toEqual([undefined, '11,98 €, más IVA, en tu próxima factura']);
  });

  it('baja: con el texto de Legal, como la del Área, una sola vez y sin interrumpir nada', async () => {
    const { ws, wa } = cuenta({ productos: [tienda] });
    const p = await proponerAccion(wa, 'baja', {});
    expect(p.resumen).toBe(TEXTO_BAJA);
    expect(bajaDeCuentaPedida(ws.id, Date.now())).toBe(false);
    const { resultado } = await confirmarAccion(p.id, wa);
    const [s] = solicitudes(ws);
    expect(s.external_id).toMatch(/^gestion-[0-9a-f]{64}$/);
    expect(JSON.parse(s.meta)).toMatchObject({ gestionPortal: 'finalizar', objetivoTipo: 'cuenta' });
    expect(resultado.texto).toContain('De momento no se interrumpe ningún servicio.');
    expect(bajaDeCuentaPedida(ws.id, Date.now())).toBe(true);
    expect(negocioGet<{ status: string }>('SELECT status FROM workspace_subscriptions WHERE workspace_id = ?', ws.id)!.status).toBe('active');
    expect(correo.enviados[0].details).toContainEqual({ label: 'Solicitud', value: 'Baja del contrato' });
    expect(await codigoDe(proponerAccion(wa, 'baja', {}))).toBe('baja_ya_solicitada');
    expect(gestionDeCuenta(ws).bajaSolicitada).toBe(true);
  });

  it('baja sin un usuario del Área: vale igual, detiene los cobros y no se repite', async () => {
    const { ws, wa } = cuenta({ titular: false, productos: [tienda] });
    const cuota = negocioGet<{ id: string }>('SELECT id FROM workspace_subscriptions WHERE workspace_id = ?', ws.id)!.id;
    const vence = Date.now() + 300 * 86_400_000;
    expect(dadaDeBaja(cuota, vence)).toBe(false);
    await confirmarAccion((await proponerAccion(wa, 'baja', {})).id, wa);
    expect(solicitudes(ws)).toMatchObject([{ kind: 'support', subject: 'Baja del contrato' }]);
    expect(dadaDeBaja(cuota, vence)).toBe(true);
    expect(gestionDeCuenta(ws).bajaSolicitada).toBe(true);
    expect(await codigoDe(proponerAccion(wa, 'baja', {}))).toBe('baja_ya_solicitada');
  });

  it('un tope al día por cuenta, que no afecta a la baja', async () => {
    const { wa } = cuenta();
    for (let i = 0; i < SOLICITUDES_POR_CUENTA_Y_DIA; i++) await confirmarAccion((await proponerAccion(wa, 'soporte', { texto: `Consulta número ${i}` })).id, wa);
    expect(await codigoDe(proponerAccion(wa, 'soporte', { texto: 'Una consulta más' }))).toBe('tope_solicitudes');
    await confirmarAccion((await proponerAccion(wa, 'baja', {})).id, wa);
  });
});

describe('si cambia el teléfono de la cuenta', () => {
  it('el número anterior deja de valer al momento, con lo que tuviera pendiente', async () => {
    const { ws, wa } = cuenta();
    escribe(wa, 'Mi factura de Cuenta privada');
    const p = await proponerAccion(wa, 'soporte', { texto: 'Una consulta cualquiera' });
    const salida = encolarSalida({ waId: wa, tipo: 'respuesta', texto: 'Hola', urgente: true })!;
    updateWorkspace(ws.id, { contact_phone: '+34611999888' });
    expect(cuentaDeNumero(wa)).toBeNull();
    expect(numerosDeCuenta(ws.id)).toEqual([]);
    expect(await codigoDe(confirmarAccion(p.id, wa))).not.toBe('sin error');
    // Ni antes ni después de retirarlo se lee lo que habló la cuenta.
    expect(historialDe(wa, 'x')).toEqual([]);
    await whatsappTick();
    expect(negocioGet('SELECT id FROM whatsapp_numbers WHERE wa_id = ?', wa)).toBeUndefined();
    expect(negocioGet<{ estado: string }>('SELECT estado FROM whatsapp_salida WHERE id = ?', salida)!.estado).toBe('fallido');
    expect(historialDe(wa, 'x')).toEqual([]);
    escribe(wa, 'Hola, ¿qué servicios tenéis?', Date.now() + 1000);
    expect(historialDe(wa, 'x', Date.now() + 2000).map((m) => m.texto)).toEqual(['Hola, ¿qué servicios tenéis?']);
  });

  it('puede volver a vincularse, y el vinculado con el código del correo sigue', async () => {
    const { ws, wa } = cuenta();
    updateWorkspace(ws.id, { contact_phone: '+34611999777' });
    expect(cuentaDeNumero(wa)).toBeNull();
    updateWorkspace(ws.id, { contact_phone: `+${wa}` });
    expect(await verificarNumero(wa, ws.client_code!)).toBe('vinculado');
    negocioRun("UPDATE whatsapp_numbers SET method = 'correo' WHERE wa_id = ?", wa);
    updateWorkspace(ws.id, { contact_phone: '+34611999777' });
    await whatsappTick();
    expect(cuentaDeNumero(wa)?.id).toBe(ws.id);
  });
});

describe('de qué cuenta es lo que se ha hablado', () => {
  const textos = (ws: WorkspaceRow) => partesDeCuenta(ws.id).map((p) => mensajesDeParte(p).map((m) => m.texto));
  const quedan = (w: string) => negocioAll<{ texto: string }>('SELECT texto FROM whatsapp_messages WHERE wa_id = ? ORDER BY created_at', w).map((m) => m.texto);
  const conversacion = (w: string) => negocioGet<{ workspace_id: string | null; nombre_perfil: string | null; historial_desde: number | null }>('SELECT workspace_id, nombre_perfil, historial_desde FROM whatsapp_conversations WHERE wa_id = ?', w);

  /** Un número que deja la cuenta A y, después de que escriba quien lo tiene ahora, pasa a la B. */
  async function dosCuentas() {
    const a = cuenta();
    const b = cuenta();
    registrarEntrada({ waId: a.wa, wamid: `wamid.g${++n}`, tipo: 'texto', texto: 'De la cuenta A', nombrePerfil: 'Ana' });
    encolarSalida({ waId: a.wa, tipo: 'respuesta', texto: 'Respuesta para A', urgente: true });
    updateWorkspace(a.ws.id, { contact_phone: '+34611999555' });
    await whatsappTick();
    return { a, b };
  }

  it('al dejar la cuenta, se entrega a esa cuenta y no a la siguiente', async () => {
    const { a, b } = await dosCuentas();
    escribe(a.wa, 'De nadie todavía', Date.now() + 1000);
    expect(textos(a.ws)).toEqual([['De la cuenta A']]);
    updateWorkspace(b.ws.id, { contact_phone: `+${a.wa}` });
    expect(await verificarNumero(a.wa, getWorkspace(b.ws.id)!.client_code!)).toBe('vinculado');
    escribe(a.wa, 'De la cuenta B', Date.now() + 2000);
    expect(textos(a.ws)).toEqual([['De la cuenta A']]);
    expect(textos(b.ws)).toEqual([['De nadie todavía', 'De la cuenta B']]);
    expect(partesDeCuenta(a.ws.id)[0].nombrePerfil).toBeNull();
  });

  it('un número que pasa directamente a otra cuenta tampoco se lleva lo anterior', async () => {
    const a = cuenta();
    const b = cuenta();
    escribe(a.wa, 'De la cuenta A');
    updateWorkspace(b.ws.id, { contact_phone: `+${a.wa}` });
    expect(await verificarNumero(a.wa, getWorkspace(b.ws.id)!.client_code!)).toBe('vinculado');
    escribe(a.wa, 'De la cuenta B', Date.now() + 1000);
    expect([textos(a.ws), textos(b.ws)]).toEqual([[['De la cuenta A']], [['De la cuenta B']]]);
  });

  it('suprimir una cuenta elimina solo lo suyo, también de un número que ya no tiene', async () => {
    const { a, b } = await dosCuentas();
    updateWorkspace(b.ws.id, { contact_phone: `+${a.wa}` });
    await verificarNumero(a.wa, getWorkspace(b.ws.id)!.client_code!);
    escribe(a.wa, 'De la cuenta B', Date.now() + 1000);
    suprimirConversaciones(a.ws.id);
    expect(quedan(a.wa)).toEqual(['De la cuenta B']);
    expect(conversacion(a.wa)).toMatchObject({ workspace_id: b.ws.id, nombre_perfil: null, historial_desde: null });
    expect(negocioGet("SELECT id FROM whatsapp_salida WHERE wa_id = ? AND texto = 'Respuesta para A'", a.wa)).toBeUndefined();
    expect(partesDeCuenta(a.ws.id)).toEqual([]);
    negocioRun('DELETE FROM whatsapp_numbers WHERE workspace_id = ?', b.ws.id);
    suprimirConversaciones(b.ws.id);
    expect(conversacion(a.wa)).toBeUndefined();
  });

  it('también la respuesta que se puso en cola en el mismo milisegundo en que el número deja la cuenta', async () => {
    const a = cuenta();
    registrarEntrada({ waId: a.wa, wamid: `wamid.g${++n}`, tipo: 'texto', texto: 'De la cuenta A', nombrePerfil: 'Ana' });
    updateWorkspace(a.ws.id, { contact_phone: '+34611999555' });
    const reloj = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5);
    try {
      encolarSalida({ waId: a.wa, tipo: 'respuesta', texto: 'Respuesta para A', urgente: true });
      await whatsappTick();
    } finally {
      reloj.mockRestore();
    }
    suprimirConversaciones(a.ws.id);
    expect(negocioGet('SELECT id FROM whatsapp_salida WHERE wa_id = ?', a.wa)).toBeUndefined();
  });

  it('suprimir la cuenta que tiene hoy el número conserva lo de la anterior, y sin nadie más no queda nada', async () => {
    const { a, b } = await dosCuentas();
    updateWorkspace(b.ws.id, { contact_phone: `+${a.wa}` });
    await verificarNumero(a.wa, getWorkspace(b.ws.id)!.client_code!);
    escribe(a.wa, 'De la cuenta B', Date.now() + 1000);
    negocioRun('DELETE FROM whatsapp_numbers WHERE workspace_id = ?', b.ws.id);
    suprimirConversaciones(b.ws.id);
    expect(textos(a.ws)).toEqual([['De la cuenta A']]);
    // Quien escriba después desde ese número sigue sin leerlo.
    expect(conversacion(a.wa)).toMatchObject({ workspace_id: null });
    expect(historialDe(a.wa, 'x')).toEqual([]);
    suprimirConversaciones(a.ws.id);
    expect(conversacion(a.wa)).toBeUndefined();
  });

  it('lo de una cuenta eliminada nunca pasa a la siguiente, tuviera aún el número o lo hubiera dejado', async () => {
    // Ya lo había dejado.
    const { a, b } = await dosCuentas();
    deleteWorkspace(a.ws.id);
    updateWorkspace(b.ws.id, { contact_phone: `+${a.wa}` });
    expect(await verificarNumero(a.wa, getWorkspace(b.ws.id)!.client_code!)).toBe('vinculado');
    escribe(a.wa, 'De la cuenta B', Date.now() + 1000);
    expect(textos(b.ws)).toEqual([['De la cuenta B']]);
    // Aún lo tenía.
    const c = cuenta();
    const d = cuenta();
    escribe(c.wa, 'De la cuenta C');
    deleteWorkspace(c.ws.id);
    updateWorkspace(d.ws.id, { contact_phone: `+${c.wa}` });
    expect(await verificarNumero(c.wa, getWorkspace(d.ws.id)!.client_code!)).toBe('vinculado');
    escribe(c.wa, 'De la cuenta D', Date.now() + 1000);
    expect(textos(d.ws)).toEqual([['De la cuenta D']]);
  });

  it('lo de una cuenta eliminada es de quien ha sido cliente: no se lee ni se purga a los 30 días', () => {
    const { ws, wa } = cuenta();
    escribe(wa, 'Mi factura');
    deleteWorkspace(ws.id);
    expect(conversacion(wa)!.historial_desde).toBeGreaterThan(0);
    purgarWhatsapp(Date.now() + 40 * DIA);
    expect(quedan(wa)).toEqual(['Mi factura']);
  });

  it('al actualizar, lo de quien dejó una cuenta antes queda apuntado con su última acción', async () => {
    const { ws, wa } = cuenta();
    escribe(wa, 'De cuando era cliente');
    await proponerAccion(wa, 'soporte', { texto: 'Una consulta cualquiera' });
    negocioRun('DELETE FROM whatsapp_numbers WHERE wa_id = ?', wa);
    negocioRun('UPDATE whatsapp_conversations SET workspace_id = NULL WHERE wa_id = ?', wa);
    negocioRun('DROP TABLE whatsapp_tramos');
    closeDb();
    initDb();
    expect(textos(ws)).toEqual([['De cuando era cliente']]);
    expect(conversacion(wa)!.historial_desde).toBeGreaterThan(0);
    // Repetirlo no apunta nada dos veces.
    closeDb();
    initDb();
    expect(textos(ws)).toHaveLength(1);
  });
});

describe('quien todavía no es cliente', () => {
  it('tiene sus propias respuestas con IA y no gasta las de los clientes', () => {
    negocioRun('DELETE FROM whatsapp_ia_usos');
    const wa = '34655000001';
    for (let i = 0; i < IA_SIN_CUENTA_POR_NUMERO; i++) expect(usarIa(wa, { wamid: `w${i}`, texto: '¿Hacéis tiendas?' }).permitido).toBe(true);
    expect(usarIa(wa, { wamid: 'w', texto: '¿Hacéis tiendas?' })).toEqual({ permitido: false, motivo: 'numero' });
    negocioRun("UPDATE whatsapp_ia_usos SET n = ? WHERE wa_id = 'sin:34655000001'", IA_SIN_CUENTA_AL_DIA);
    expect(usarIa('34655000002', { wamid: 'w', texto: 'Hola' })).toEqual({ permitido: false, motivo: 'global' });
    expect(usarIa(cuenta().wa, { wamid: 'w', texto: 'Hola' }).permitido).toBe(true);
    // Con la IA desactivada en los ajustes, para nadie.
    guardarAjustesWhatsapp({ ...AJUSTES_POR_DEFECTO, activo: true, topeAccionesDiario: 1000, topeIaPorNumero: 0 });
    expect(usarIa('34655000003', { wamid: 'w', texto: 'Hola' }).permitido).toBe(false);
    guardarAjustesWhatsapp({ ...AJUSTES_POR_DEFECTO, activo: true, topeAccionesDiario: 1000 });
  });

  it('su conversación se elimina a los 30 días; la de un cliente y la de quien lo fue, no', () => {
    const hace = Date.now() - 31 * DIA;
    const { ws, wa } = cuenta();
    const antiguo = cuenta();
    escribe('34655000010', 'Hola', hace);
    escribe('34655000011', 'Hola', Date.now() - 29 * DIA);
    escribe(wa, 'Hola', hace);
    escribe(antiguo.wa, 'Hola', hace);
    quitarNumero(antiguo.ws.id, negocioGet<{ id: string }>('SELECT id FROM whatsapp_numbers WHERE wa_id = ?', antiguo.wa)!.id);
    purgarWhatsapp();
    const quedan = (w: string) => negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM whatsapp_messages WHERE wa_id = ?', w)!.n;
    expect([quedan('34655000010'), quedan('34655000011'), quedan(wa), quedan(antiguo.wa)]).toEqual([0, 1, 1, 1]);
    expect(ws.id).toBeTruthy();
  });

  it('también si le atendía una persona, con los avisos que lo citan; de quien lleva siempre una persona queda solo esa marca', () => {
    const hace = Date.now() - 31 * DIA;
    const marca = (w: string, campos: string) => negocioRun(`UPDATE whatsapp_conversations SET ${campos} WHERE wa_id = ?`, w);
    const fila = (w: string) => negocioGet<{ id: string; persona_fija: number | null; nombre_perfil: string | null; motivo: string | null }>('SELECT id, persona_fija, nombre_perfil, motivo FROM whatsapp_conversations WHERE wa_id = ?', w);
    escribe('34655000020', 'Quiero hablar con una persona', hace);
    marca('34655000020', "estado = 'persona', motivo = 'Quiere una tienda'");
    escribe('34655000021', 'Sobre la propuesta', hace);
    marca('34655000021', "estado = 'persona', persona_fija = 1, nombre_perfil = 'Ana', motivo = 'Quiere una tienda'");
    const citas = ['34655000020', '34655000021'].map((w) => encolarSalida({ waId: '34600000999', tipo: 'aviso_admin', texto: 'Quiere una tienda', conversationId: fila(w)!.id, urgente: true })!);
    purgarWhatsapp();
    expect(fila('34655000020')).toBeUndefined();
    expect(fila('34655000021')).toMatchObject({ persona_fija: 1, nombre_perfil: null, motivo: null });
    expect(negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM whatsapp_messages WHERE wa_id IN ('34655000020', '34655000021')")!.n).toBe(0);
    for (const c of citas) expect(negocioGet('SELECT id FROM whatsapp_salida WHERE id = ?', c)).toBeUndefined();
  });
});


describe('saldo orientativo de los cambios en la web', () => {
  const texto = 'Cambiar el horario de viernes';
  const condiciones = (resumen: string) => {
    expect(resumen).toContain('El tiempo necesario está pendiente de valoración.');
    expect(resumen).toContain('Cualquier coste adicional deberá presupuestarse antes de empezar el trabajo.');
    expect(resumen).toContain('Confirmar el envío no reserva ni consume minutos ni implica aceptar un cargo.');
    expect(resumen.endsWith(DECLARACION_CAMBIO.texto)).toBe(true);
    expect(resumen.length).toBeLessThanOrEqual(1024);
  };
  let cuota = '';
  let horaId = '';
  beforeAll(() => {
    const hora = createProduct({ name: 'Hora de cambios de prueba', category: 'custom', billing_model: 'flat_one_off', price_cents: 3900, tax_rate: 21, currency: 'EUR' });
    horaId = hora.id;
    updateProduct(hora.id, { change_minutes: 60 });
    cuota = createProduct({ name: 'Cuota web de prueba', category: 'web', billing_model: 'subscription', interval: 'monthly', price_cents: 5900, currency: 'EUR' }).id;
    updateProduct(cuota, { change_minutes: 30 });
  });
  it('sin tarifa no afirma saldo ni coste; un número no vinculado no accede a la propuesta', async () => {
    const { ws, wa } = cuenta({ productos: [cuota] });
    updateProduct(horaId, { active: 0 });
    try {
      expect(resumenMinutos(ws.id, [mesDe(Date.now())])[0].incluidos).toBe(30);
      expect(gestionDeCuenta(ws).cambiosWeb).toBeNull();
      const p = await proponerAccion(wa, 'cambio_web', { texto });
      expect(p.resumen).toContain('No tenemos una tarifa confirmada para mostrar.');
      expect(p.resumen).not.toMatch(/0 minutos|0\s*€|ronda de ajustes|30 minutos/);
      condiciones(p.resumen);
      expect(await codigoDe(proponerAccion('34655501234', 'cambio_web', { texto }))).toBe('no_verificado');
      expect(solicitudes(ws)).toHaveLength(0);
    } finally { updateProduct(horaId, { active: 1 }); }
  });
  it('saldo de 30, 1 y 0 minutos: información, no consumo, presupuesto ni cargo al confirmar', async () => {
    for (const gastados of [0, 29, 30]) {
      const { ws, wa } = cuenta({ productos: [cuota] });
      if (gastados) registrarMinutos({ workspaceId: ws.id, concepto: 'cambio', quien: 'persona', minutos: gastados, referencia: `saldo-${ws.id}`, actor: 'prueba' });
      const antes = resumenMinutos(ws.id, [mesDe(Date.now())]);
      const p = await proponerAccion(wa, 'cambio_web', { texto });
      condiciones(p.resumen);
      if (gastados < 30) {
        expect(p.resumen).toContain(gastados === 0 ? 'Saldo disponible de la cuenta este mes: 30 minutos incluidos.' : 'Saldo disponible de la cuenta este mes: 1 minuto incluido.');
        expect(p.resumen).not.toMatch(/€|IVA/);
      } else {
        expect(p.resumen).toContain('Tu cuenta no tiene minutos incluidos disponibles este mes.');
        expect(p.resumen).toMatch(/19,50\s*€ sin IVA por cada 30 minutos/);
      }
      expect(solicitudes(ws)).toHaveLength(0);
      expect((await confirmarAccion(p.id, wa)).resultado.resultado).toBe('hecho');
      expect(solicitudes(ws)).toHaveLength(1);
      expect(resumenMinutos(ws.id, [mesDe(Date.now())])).toEqual(antes);
      expect(listPendingCharges(ws.id, 'pending')).toHaveLength(0);
      expect(negocioGet<{n:number}>('SELECT COUNT(*) AS n FROM quotes WHERE workspace_id=?', ws.id)!.n).toBe(0);
      expect(negocioGet<{n:number}>('SELECT COUNT(*) AS n FROM workspace_invoices WHERE workspace_id=?', ws.id)!.n).toBe(0);
    }
  });
  it('un texto largo y un dato retirado no recortan las condiciones ni la declaración', async () => {
    const { ws, wa } = cuenta({ productos: [cuota] });
    const antes = resumenMinutos(ws.id, [mesDe(Date.now())]);
    const largo = (`${texto}. Mi DNI es 12345678Z. ` + 'detalle '.repeat(280)).slice(0, 2000);
    const p = await proponerAccion(wa, 'cambio_web', { texto: largo });
    condiciones(p.resumen);
    expect(p.resumen).toContain('…»');
    expect(p.resumen).toContain('Por seguridad, he retirado del texto');
    expect(p.resumen).not.toContain('12345678Z');
    expect((await confirmarAccion(p.id, wa)).resultado.resultado).toBe('hecho');
    expect(solicitudes(ws)).toHaveLength(1);
    expect(solicitudes(ws)[0]!.message).not.toContain('12345678Z');
    expect(resumenMinutos(ws.id, [mesDe(Date.now())])).toEqual(antes);
    expect(listPendingCharges(ws.id, 'pending')).toHaveLength(0);
  });
  it('no anuncia una tarifa de otra moneda como coste de esta cuenta', async () => {
    const { ws, wa } = cuenta();
    updateProduct(horaId, { currency: 'USD' });
    try {
      const p = await proponerAccion(wa, 'cambio_web', { texto });
      condiciones(p.resumen);
      expect(p.resumen).toContain('No tenemos una tarifa confirmada en la moneda de tu cuenta.');
      expect(p.resumen).not.toMatch(/19,50|USD|\$/);
      expect(solicitudes(ws)).toHaveLength(0);
    } finally { updateProduct(horaId, { currency: 'EUR' }); }
  });
  it('construcción: ronda de ajustes sin anunciar cobertura ilimitada ni precio', async () => {
    const { ws, wa } = cuenta();
    const q = createQuote({ workspaceId: ws.id, customerName: 'Taller ficticio', email: CORREO, title: 'Web', lines: [{ label: 'Web', qty: 1, unitCents: 90000 }] }, 'admin', null);
    negocioRun("INSERT INTO encargos_web (id, quote_id, titulo, tipo, etapa, created_at, updated_at) VALUES ('enc_obra_saldo', ?, 'Web', 'web', 'construccion', 1, 1)", q.id);
    const p = await proponerAccion(wa, 'cambio_web', { texto });
    expect(p.resumen).toContain('En tu cuenta consta un encargo pendiente de entrega. Revisaremos si esta solicitud corresponde a una ronda de ajustes incluida.');
    condiciones(p.resumen);
    expect(p.resumen).not.toMatch(/€|IVA|ilimitad/);
  });
});
