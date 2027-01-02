/**
 * El correo del titular sin confirmar: se avisa al cliente solo cuando hace falta,
 * con recordatorios contados, y a la administración antes de que se suspenda.
 * Los registradores, el DNS y el envío son dobles.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Correo { to: string; subject: string; paragraphs: string[]; details?: { label: string; value: string }[] }
const falso = vi.hoisted(() => ({ correos: [] as unknown[], admin: [] as { heading: string; paragraphs: string[] }[], sale: true, dns: new Map<string, string[] | null>() }));
vi.mock('../src/brandmail', async (original) => ({
  ...(await original<object>()),
  sendBrandMail: async (m: unknown) => (falso.sale && falso.correos.push(m), { ok: falso.sale }),
  notifyAdmin: async (n: { heading: string; paragraphs: string[] }) => (falso.admin.push(n), true),
}));
vi.mock('../src/dnspropio', async (original) => ({ ...(await original<object>()), leerServidores: async (d: string) => falso.dns.get(d) ?? null }));

import { closeDb, createWorkspaceRow, initDb, negocioGet, negocioRun, updateWorkspace } from '../src/db';
import { guardarAjustesRegistrador } from '../src/registrador';
import { verificacionTitularTick } from '../src/verificaciontitular';

const HORA = 3_600_000;
const DAY = 24 * HORA;
const NS = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
const correos = () => falso.correos as Correo[];

let estado: string | undefined;
let reenvios: string[];
let consultas = 0;
let sinRed = false;
let enCuenta = true;
let ahora = Date.UTC(2026, 11, 26, 9);
let n = 0;

const json = (c: unknown) => new Response(JSON.stringify(c));
async function fetchDoble(entrada: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(entrada));
  if (sinRed) throw new TypeError('fetch failed');
  if (url.pathname.includes('/registrar/')) return enCuenta ? json({ success: true, result: { domain_name: url.pathname.split('/').pop(), status: 'active', expires_at: new Date(ahora + 300 * DAY).toISOString() } }) : new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'not found' }] }), { status: 404 });
  if (url.host === 'api.cloudflare.com') return json({ success: true, result: [{ id: 'z', name: url.searchParams.get('name'), name_servers: NS }] });
  const p = Object.fromEntries(new URLSearchParams(String(init.body)));
  if (url.pathname.includes('resendverificationmail')) reenvios.push(p.domain);
  else {
    consultas++;
    expect(p.infoType).toBe('contact');
  }
  return json({ success: true, errorCode: 0, responseData: { name: p.domain, contactOwner: { email: 'ana@correo.test', verificationstatus: estado } } });
}

function dominio(registrador: 'cloudflare' | 'dondominio', campos: { correo?: string | null; antiguedad?: number; ws?: string } = {}): string {
  n++;
  const ws = campos.ws ? { id: campos.ws } : createWorkspaceRow(`Cuenta ${n}`);
  updateWorkspace(ws.id, { billing_email: campos.correo === undefined ? 'ana@correo.test' : campos.correo } as never);
  const nombre = `negocio${n}.${registrador === 'cloudflare' ? 'com' : 'es'}`;
  const alta = ahora - (campos.antiguedad ?? 0);
  negocioRun(
    "INSERT INTO registros_dominio (id, dominio, workspace_id, registrador, estado, expira_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'hecho', ?, ?, ?)",
    `reg_${n}`, nombre, ws.id, registrador, ahora + 300 * DAY, alta, alta,
  );
  falso.dns.set(nombre, NS);
  return nombre;
}
const pasar = async (ms: number) => {
  ahora += ms;
  await verificacionTitularTick(ahora);
};
const guardado = () => negocioGet<{ verif_estado: string; verif_avisos: number }>('SELECT verif_estado, verif_avisos FROM registros_dominio')!;

beforeAll(() => {
  initDb();
  vi.stubGlobal('fetch', fetchDoble);
  guardarAjustesRegistrador({ cloudflare: { accountId: 'a'.repeat(32), token: 'token-de-prueba-cloudflare' }, dondominio: { usuario: 'usuario', clave: 'clave-de-prueba' } });
});
afterAll(() => {
  vi.unstubAllGlobals();
  closeDb();
});
beforeEach(() => {
  ahora += 30 * DAY;
  [estado, reenvios, consultas, sinRed] = ['inprocess', [], 0, false];
  falso.correos.length = 0;
  falso.admin.length = 0;
  falso.sale = true;
  enCuenta = true;
  falso.dns = new Map([['cloudflare.com', ['ns3.cloudflare.com']]]);
  negocioRun('DELETE FROM registros_dominio');
});

describe('Dondominio', () => {
  it.each(['verified', 'notapplicable', undefined, 'otro'])('con «%s» no escribe a nadie', async (e) => {
    estado = e;
    dominio('dondominio');
    for (let i = 0; i < 20; i++) await pasar(DAY);
    expect(correos()).toEqual([]);
    expect(falso.admin).toEqual([]);
  });

  it('avisa una vez, recuerda dos con el mensaje reenviado y después lo deja en manos de una persona', async () => {
    const d = dominio('dondominio');
    await pasar(0);
    expect(correos()).toHaveLength(1);
    expect(correos()[0].to).toBe('ana@correo.test');
    expect(correos()[0].details).toContainEqual({ label: 'Correo que debes confirmar', value: 'ana@correo.test' });
    expect(correos()[0].paragraphs.join(' ')).toContain('contraseña');
    expect(reenvios).toEqual([]);
    for (let i = 0; i < 9; i++) await pasar(DAY);
    expect(correos()).toHaveLength(3);
    expect(correos()[1].subject).toContain('Recordatorio');
    expect(reenvios).toEqual([d, d]);
    expect(falso.admin).toEqual([]);
    for (let i = 0; i < 6; i++) await pasar(DAY);
    expect(correos()).toHaveLength(3);
    expect(falso.admin).toHaveLength(1);
  });

  it.each(['dondominio', 'cloudflare'] as const)('varios dominios de una cuenta en %s van en un solo correo; los de otra, aparte', async (registrador) => {
    const ws = createWorkspaceRow('Cuenta con varios').id;
    const suyos = [dominio(registrador, { ws }), dominio(registrador, { ws })];
    const otro = dominio(registrador);
    await pasar(0);
    expect(correos()).toHaveLength(2);
    expect(correos()[0].details![0]).toEqual({ label: 'Dominios', value: suyos.join(', ') });
    expect(correos()[1].details![0]).toEqual({ label: 'Dominio', value: otro });
    expect(JSON.stringify(correos()[0])).not.toContain(otro);
    for (let i = 0; i < 7; i++) await pasar(DAY);
    expect(correos()).toHaveLength(4);
  });

  it('al confirmarlo se deja de escribir y consta', async () => {
    dominio('dondominio');
    await pasar(0);
    estado = 'verified';
    for (let i = 0; i < 6; i++) await pasar(DAY);
    expect(correos()).toHaveLength(1);
    expect(guardado()).toEqual({ verif_estado: 'confirmado', verif_avisos: 0 });
    expect(negocioGet("SELECT 1 FROM audit_log WHERE action = 'domain_verification_done'")).toBeTruthy();
  });

  it('con la confirmación caducada avisa a las dos partes y pide otro mensaje', async () => {
    estado = 'failed';
    const d = dominio('dondominio');
    await pasar(0);
    expect(reenvios).toEqual([d]);
    expect(correos()[0].paragraphs.join(' ')).toContain('que te envíe de nuevo el mensaje');
    expect(falso.admin).toHaveLength(1);
  });

  it('sin una dirección que lea el cliente, avisa a la administración una vez a la semana', async () => {
    dominio('dondominio', { correo: null });
    for (let i = 0; i < 6; i++) await pasar(DAY);
    expect(correos()).toEqual([]);
    expect(falso.admin).toHaveLength(1);
    expect(falso.admin[0].paragraphs.join(' ')).toContain('No se ha podido avisar');
  });

  it.each([['sin dirección', null, true], ['con el envío caído', 'ana@correo.test', false]] as const)('%s, no se piden mensajes al registrador sin límite', async (_n, correo, sale) => {
    estado = 'failed';
    dominio('dondominio', { correo });
    falso.sale = sale;
    const fechas: number[] = [];
    for (let i = 0; i < 60; i++) {
      const antes = reenvios.length;
      await pasar(DAY);
      if (reenvios.length > antes) fechas.push(i);
    }
    expect(correos()).toEqual([]);
    expect(fechas).toEqual(correo ? [0, 4, 8] : []);
  });

  it('solo dice «15 días» si la petición es de hoy', async () => {
    dominio('dondominio');
    dominio('dondominio', { antiguedad: 9 * DAY });
    await pasar(0);
    const textos = correos().map((c) => c.paragraphs.join(' '));
    expect(textos.filter((t) => t.includes('en un plazo de 15 días'))).toHaveLength(1);
    expect(textos.filter((t) => t.includes('Confírmalo cuanto antes'))).toHaveLength(1);
  });

  it('un correo que no sale no cuenta como avisado', async () => {
    dominio('dondominio');
    falso.sale = false;
    await pasar(0);
    expect(guardado().verif_avisos).toBe(0);
    falso.sale = true;
    await pasar(DAY);
    expect(correos()).toHaveLength(1);
  });

  it('se mira cada hora el primer día y tras un corte; después, cada día', async () => {
    estado = 'notapplicable';
    dominio('dondominio');
    await pasar(0);
    await pasar(HORA / 2);
    expect(consultas).toBe(1);
    await pasar(HORA);
    expect(consultas).toBe(2);
    await pasar(2 * DAY);
    await pasar(2 * HORA);
    expect(consultas).toBe(3);
    sinRed = true;
    await pasar(DAY);
    sinRed = false;
    await pasar(HORA);
    expect(consultas).toBe(4);
    expect(guardado().verif_estado).toBe('no_aplica');
  });
});

describe('Cloudflare', () => {
  it('avisa al registrarlo y una vez más a los siete días, sin dar por hecho que falte', async () => {
    dominio('cloudflare');
    for (let i = 0; i < 20; i++) await pasar(i ? DAY : 0);
    expect(correos()).toHaveLength(2);
    expect(correos()[1].paragraphs.join(' ')).toContain('Si ya has confirmado esa dirección');
    expect(correos()[0].paragraphs.join(' ')).toContain('15 días');
    expect(falso.admin).toEqual([]);
  });

  it('un dominio anterior no recibe el aviso', async () => {
    dominio('cloudflare', { antiguedad: 40 * DAY });
    await pasar(0);
    expect(correos()).toEqual([]);
  });

  it('sin sus servidores DNS en dos lecturas avisa una vez, y al volver lo da por resuelto', async () => {
    const d = dominio('cloudflare', { antiguedad: 40 * DAY });
    falso.dns.set(d, ['ns1.aparcado.test']);
    await pasar(0);
    expect(correos()).toEqual([]);
    await pasar(HORA);
    expect(correos()[0].subject).toBe(`${d} puede estar suspendido`);
    expect(falso.admin).toHaveLength(1);
    await pasar(DAY);
    expect(correos()).toHaveLength(1);
    falso.dns.set(d, NS);
    await pasar(DAY);
    expect(guardado().verif_estado).toBe('sin_dato');
  });

  it('si no contesta ningún dominio, el fallo es de aquí y no se escribe', async () => {
    dominio('cloudflare', { antiguedad: 40 * DAY });
    falso.dns.clear();
    for (let i = 0; i < 3; i++) await pasar(DAY);
    expect(correos()).toEqual([]);
    expect(falso.admin).toEqual([]);
  });

  it('un fallo al leer su DNS no es una suspensión; que el dominio no exista, sí', async () => {
    const d = dominio('cloudflare', { antiguedad: 40 * DAY });
    falso.dns.set(d, null);
    for (let i = 0; i < 5; i++) await pasar(DAY);
    expect(correos()).toEqual([]);
    expect(falso.admin).toEqual([]);
    falso.dns.set(d, []);
    await pasar(DAY);
    await pasar(HORA);
    expect(correos()).toHaveLength(1);
  });

  it('un dominio que el cliente se ha llevado no recibe el aviso, y sin saberlo se espera', async () => {
    const d = dominio('cloudflare', { antiguedad: 40 * DAY });
    falso.dns.set(d, ['ns1.otro.test']);
    enCuenta = false;
    for (let i = 0; i < 5; i++) await pasar(DAY);
    expect(correos()).toEqual([]);
    expect(falso.admin).toEqual([]);
  });

  it('si el aviso de suspensión no sale, se repite hasta que sale', async () => {
    const d = dominio('cloudflare', { antiguedad: 40 * DAY });
    falso.dns.set(d, []);
    falso.sale = false;
    await pasar(0);
    await pasar(HORA);
    expect(falso.admin).toHaveLength(1);
    falso.sale = true;
    await pasar(HORA);
    await pasar(DAY);
    expect(correos()).toHaveLength(1);
    expect(guardado().verif_estado).toBe('suspendido');
  });
});
