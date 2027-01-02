/**
 * La puesta en marcha en el resumen del Área de clientes (`altaportal.ts`): qué
 * se espera del cliente en cada estado del alta, quién ve su enlace y cuándo
 * deja de darse. El recorrido completo del alta está en `altaweb.test.ts`.
 */
import type { FastifyInstance } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { altasDeCuenta } from '../src/altaportal';
import { enlaceAlta, getAlta, getAltaPorToken } from '../src/altaweb';
import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { closeDb, createUser, createWorkspaceRow, initDb, insertPortalKey, negocioRun, updateWorkspace } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { cifrarSecreto } from '../src/registrador';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword } from '../src/util';
import { confirmarAccion, proponerAccion, verificarNumero } from '../src/whatsapp';

const DIA = 86_400_000;
let app: FastifyInstance;
let clave = '';
let ws: WorkspaceRow;
let otra: WorkspaceRow;
let titular: UserRow;
let miembro: UserRow;
let ajeno: UserRow;
let n = 0;

/** Un alta en el estado que se quiera, sin recorrer el circuito. */
function alta(campos: Record<string, unknown> = {}): { id: string; token: string } {
  const token = randomBytes(32).toString('base64url');
  const fila: Record<string, unknown> = {
    id: `alw_${++n}`,
    workspace_id: ws.id,
    quote_id: `q_${n}`,
    negocio: 'Panadería Ruiz',
    token_hash: createHash('sha256').update(token).digest('hex'),
    token_enc: cifrarSecreto(token),
    created_at: Date.now() + n,
    updated_at: Date.now(),
    ...campos,
  };
  const claves = Object.keys(fila);
  negocioRun(`INSERT INTO altas_web (${claves.join(', ')}) VALUES (${claves.map(() => '?').join(', ')})`, ...claves.map((k) => fila[k]));
  return { id: fila.id as string, token };
}

const dns = (listo: boolean) =>
  JSON.stringify({ web: listo, propiedad: listo, correo: listo, comprobadoAt: 1, registros: [{ tipo: 'TXT', nombre: '@', valor: 'x', para: 'correo', listo }] });
const AVISO = JSON.stringify({ domicilio: 'Calle Mayor 1', registrales: '', autorizacion: null, profesion: null, confirmadoAt: 1 });
const opciones = JSON.stringify([{ dominio: 'ruiz.es', precioCents: 900, sobrecosteCents: 0, extension: 'es' }]);

const resumen = (cuenta: string, usuario: UserRow) =>
  app.inject({ method: 'GET', url: `/api/portal/accounts/${cuenta}/overview`, headers: { authorization: `Bearer ${clave}`, 'x-portal-user': usuario.id } });

beforeAll(async () => {
  initDb();
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  ws = createWorkspaceRow('Panadería Ruiz');
  otra = createWorkspaceRow('Otra cuenta');
  titular = createUser('ana@ruiz.test', hashPassword('secreto123'), 'owner', ws.id);
  miembro = createUser('luis@ruiz.test', hashPassword('secreto123'), 'member', ws.id);
  ajeno = createUser('eva@otra.test', hashPassword('secreto123'), 'owner', otra.id);
  clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  negocioRun('DELETE FROM altas_web');
  updateWorkspace(ws.id, { contact_phone: '600 123 456', billing_address: 'Calle Mayor 1, 28001 Madrid' });
});

describe('qué se espera del cliente', () => {
  const casos: [string, Record<string, unknown>, string[]][] = [
    ['dominio nuevo sin elegir', { modo: 'nuevo', opciones, aviso_legal: AVISO }, ['elegir_dominio']],
    ['no ha dicho si tiene dominio', { modo: 'pendiente', aviso_legal: AVISO }, ['indicar_dominio']],
    ['nombre más caro sin pagar', { modo: 'nuevo', estado: 'esperando_pago_extra', dominio: 'ruiz.com', aviso_legal: AVISO }, ['pagar_dominio']],
    ['dominio propio, recién indicado', { modo: 'propio', estado: 'esperando_dns', dominio: 'ruiz.net', estado_dns: dns(false) }, ['indicar_buzones', 'registros', 'aviso']],
    ['dominio propio, con sus direcciones', { modo: 'propio', estado: 'esperando_dns', dominio: 'ruiz.net', estado_dns: dns(false), buzones: '["info"]', aviso_legal: AVISO }, ['registros']],
    ['todo correcto, se está comprobando', { modo: 'propio', estado: 'esperando_dns', fase: 'cambiar', dominio: 'ruiz.net', estado_dns: dns(true), aviso_legal: AVISO }, []],
    ['solo falta el aviso legal', { modo: 'nuevo', estado: 'publicando', dominio: 'ruiz.es', registrador: 'dondominio' }, ['aviso']],
    ['«Solo correo» no lleva aviso legal', { tipo: 'correo', modo: 'pendiente' }, ['indicar_dominio']],
    ['detenida por un fallo nuestro', { modo: 'nuevo', estado: 'atencion', dominio: 'ruiz.es', registrador: 'dondominio', aviso_legal: AVISO }, []],
    ['terminada', { modo: 'nuevo', estado: 'hecho', dominio: 'ruiz.es', hecha_at: Date.now() }, []],
  ];
  it.each(casos)('%s', (_nombre, campos, pendiente) => {
    alta(campos);
    expect(altasDeCuenta(ws.id)[0].pendiente).toEqual(pendiente);
  });

  it('sin teléfono, primero sus datos', () => {
    updateWorkspace(ws.id, { contact_phone: '' });
    alta({ modo: 'nuevo', opciones, aviso_legal: AVISO });
    expect(altasDeCuenta(ws.id)[0].pendiente).toEqual(['titular', 'elegir_dominio']);
  });
});

describe('el resumen de la cuenta', () => {
  it('el propietario recibe su enlace; un miembro u otra cuenta, nada', async () => {
    const { id, token } = alta({ modo: 'pendiente', ultimo_error: 'Detalle interno del servidor' });
    const r = await resumen(ws.id, titular);
    expect(r.statusCode).toBe(200);
    expect(r.json().altas).toHaveLength(1);
    expect(r.json().altas[0]).toMatchObject({ id, estado: 'esperando_dominio', url: `https://www.nubimio.test/dominio/${token}` });
    expect(r.body).not.toContain('Detalle interno');

    expect((await resumen(ws.id, miembro)).statusCode).toBe(403);
    expect((await resumen(ws.id, ajeno)).statusCode).toBe(403);
    expect((await resumen(otra.id, ajeno)).json().altas).toEqual([]);
  });

  it('terminada: el enlace deja de darse a los 14 días; cancelada: no aparece', () => {
    alta({ estado: 'hecho', dominio: 'ruiz.es', hecha_at: Date.now() });
    alta({ estado: 'cancelada' });
    const [a, ...resto] = altasDeCuenta(ws.id);
    expect(resto).toEqual([]);
    expect(a.url).toContain('/dominio/');
    expect(altasDeCuenta(ws.id, Date.now() + 15 * DIA)[0].url).toBeNull();
  });
});

describe('vigencia de un enlace generado para cualquier canal', () => {
  it.each([
    ['abierta', {}, 90],
    ['terminada', { estado: 'hecho' }, 14],
    ['cancelada', { estado: 'cancelada' }, 7],
  ] as const)('respeta el límite %s y no emite una URL caducada', (_nombre, campos, dias) => {
    const ahora = Date.now();
    const { id, token } = alta({ created_at: ahora, updated_at: ahora, hecha_at: ahora, ...campos });
    const a = getAlta(id)!;
    const url = `https://www.nubimio.test/dominio/${token}`;
    expect(enlaceAlta(a, undefined, ahora + dias * DIA)).toBe(url);
    expect(enlaceAlta(a, 'ruiz.es', ahora + dias * DIA)).toBe(url + '?elegir=ruiz.es');
    expect(enlaceAlta(a, undefined, ahora + dias * DIA + 1)).toBeNull();
    expect(enlaceAlta(a, 'ruiz.es', ahora + dias * DIA + 1)).toBeNull();
  });
  it('el máximo de 90 días prevalece aunque el alta haya terminado hoy', () => {
    const { id, token } = alta({ created_at: Date.now() - 91 * DIA, estado: 'hecho', hecha_at: Date.now() });
    expect(getAltaPorToken(token)).toBeNull();
    expect(enlaceAlta(getAlta(id)!)).toBeNull();
    expect(altasDeCuenta(ws.id)[0].url).toBeNull();
  });
});

describe('elección de dominio propio por WhatsApp', () => {
  it.each([0, 91])('solo ofrece los pasos si sigue vigente el enlace de un alta de %i días', async (dias) => {
    const numero = '34600123456';
    expect(await verificarNumero(numero, ws.client_code!)).toBe('vinculado');
    const { id, token } = alta({ modo: 'pendiente', created_at: Date.now() - dias * DIA });
    const propuesta = await proponerAccion(numero, 'dominio_propio', { altaId: id, dominio: 'ruiz.es' });
    expect(getAlta(id)!.dominio).toBeNull();
    const { resultado } = await confirmarAccion(propuesta.id, numero);
    expect(resultado.resultado).toBe('hecho');
    expect(getAlta(id)!.dominio).toBe('ruiz.es');
    if (dias === 0) {
      expect(resultado.url).toBe(`https://www.nubimio.test/dominio/${token}`);
      expect(resultado.boton).toBe('Ver los pasos');
      expect(resultado.texto).toContain('Sigue los pasos de configuración');
    } else {
      expect(resultado.url).toBeUndefined();
      expect(resultado.boton).toBeUndefined();
      expect(resultado.texto).toContain('Área de clientes');
      expect(resultado.texto).not.toContain(token);
    }
    await expect(confirmarAccion(propuesta.id, numero)).rejects.toMatchObject({ code: 'accion_caducada' });
  });
});
