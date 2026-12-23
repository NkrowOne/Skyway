/**
 * DNSSEC de los dominios de clientes: activado de serie, en Cloudflare y en
 * Dondominio, con el orden que no deja un dominio sin resolver, y con el cliente
 * al mando desde su Área. Los dos registradores y el DNS público son dobles.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const avisos = vi.hoisted(() => [] as { heading: string; details?: { value: string }[] }[]);
vi.mock('../src/brandmail', async (original) => ({
  ...(await original<object>()),
  notifyAdmin: async (n: { heading: string }) => (avisos.push(n), true),
}));

import { ENTRE_ACTIVACIONES_MS, dnssecTick, dominiosDeCuenta, elegirDnssec, prepararSalidaDnssec } from '../src/dnssec';
import { closeDb, createWorkspaceRow, initDb, negocioGet, negocioRun, setSetting } from '../src/db';
import { ESPERA_FIRMA_MS, guardarAjustesRegistrador } from '../src/registrador';

const HORA = 3_600_000;
const DAY = 24 * HORA;
const NS = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
const DS = { keytag: 2371, algorithm: 13, digesttype: 2, digest: 'AB'.repeat(32) };
const OTRO_DS = { ...DS, keytag: 99, digest: 'cd'.repeat(32) };

/** Lo que hay en cada registrador y todo lo que se ha cambiado, en orden. */
let zonas: Map<string, { estado: string; cambiado: string | null }>;
let publicados: Map<string, (typeof DS)[]>;
let ns: Map<string, string[]>;
let ordenes: string[];
let rotos: Set<string>;
let cfStatus = 200;
let sinRed = false;
let ahora = Date.UTC(2026, 11, 23, 8);

const json = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status });

async function fetchDoble(entrada: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(entrada));
  if (sinRed) throw new TypeError('fetch failed');
  if (url.host === 'cloudflare-dns.com') {
    const roto = rotos.has(url.searchParams.get('name')!) && !url.searchParams.has('cd');
    return json({ Status: roto ? 2 : 0 });
  }
  if (url.host === 'api.cloudflare.com') {
    if (cfStatus !== 200) return json({ success: false, errors: [{ message: 'Sin permiso' }] }, cfStatus);
    if (url.pathname.endsWith('/zones')) {
      const nombre = url.searchParams.get('name')!;
      return json({ success: true, result: zonas.has(nombre) ? [{ id: nombre, name: nombre, name_servers: NS }] : [] });
    }
    const nombre = url.pathname.split('/').at(-2)!;
    const zona = zonas.get(nombre)!;
    if (init.method === 'PATCH') {
      const { status } = JSON.parse(String(init.body)) as { status: string };
      ordenes.push(`firma ${status} ${nombre}`);
      zona.estado = status === 'active' ? 'pending' : 'disabled';
      zona.cambiado = new Date(ahora).toISOString();
    }
    const ds = zona.cambiado ? { key_tag: DS.keytag, algorithm: '13', digest_type: '2', digest: DS.digest } : {};
    return json({ success: true, result: { status: zona.estado, modified_on: zona.cambiado, ...ds } });
  }
  if (url.host === 'simple-api.dondominio.net') {
    const p = Object.fromEntries(new URLSearchParams(String(init.body)));
    const orden = url.pathname.replace(/^\/|\/$/g, '');
    const lista = publicados.get(p.domain) ?? [];
    const pedido = { keytag: Number(p.keytag), algorithm: Number(p.algorithm), digesttype: Number(p.digesttype), digest: p.digest };
    if (orden === 'domain/dnsseccreate') (ordenes.push(`ds puesto ${p.domain}`), publicados.set(p.domain, [...lista, pedido]));
    if (orden === 'domain/dnssecdelete') (ordenes.push(`ds retirado ${p.domain}`), publicados.set(p.domain, lista.filter((d) => d.keytag !== pedido.keytag)));
    const entries = publicados.get(p.domain) ?? [];
    return json({ success: true, errorCode: 0, responseData: { name: p.domain, nameservers: (ns.get(p.domain) ?? NS).map((name) => ({ name })), dnssec: { active: entries.length > 0, entries } } });
  }
  throw new Error(`Llamada inesperada: ${url.host}`);
}

let n = 0;
function dominio(registrador: 'cloudflare' | 'dondominio', ws = createWorkspaceRow(`Cuenta ${++n}`).id): { id: string; nombre: string; ws: string } {
  const nombre = `negocio${++n}.${registrador === 'cloudflare' ? 'com' : 'es'}`;
  const id = `reg_${n}`;
  negocioRun(
    "INSERT INTO registros_dominio (id, dominio, workspace_id, registrador, estado, expira_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'hecho', ?, ?, ?)",
    id, nombre, ws, registrador, ahora + 300 * DAY, ahora, ahora,
  );
  zonas.set(nombre, { estado: 'disabled', cambiado: null });
  return { id, nombre, ws };
}
const pasar = async (ms: number) => {
  ahora += ms;
  await dnssecTick(ahora);
};
const estadoDe = (d: { ws: string; id: string }) => dominiosDeCuenta(d.ws).find((x) => x.id === d.id)!.dnssec;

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
  [zonas, publicados, ns] = [new Map(), new Map(), new Map()];
  [ordenes, rotos, cfStatus, sinRed] = [[], new Set(), 200, false];
  avisos.length = 0;
  negocioRun('DELETE FROM registros_dominio');
  setSetting('dnssec.falloAt', '0');
});

describe('activar', () => {
  it('en Dondominio firma primero, espera y publica el DS después, una sola vez', async () => {
    const d = dominio('dondominio');
    await pasar(0);
    expect(ordenes).toEqual([`firma active ${d.nombre}`]);
    expect(estadoDe(d)).toEqual({ activado: true, estado: 'activando' });
    await pasar(ESPERA_FIRMA_MS / 2);
    expect(ordenes).toHaveLength(1);
    await pasar(ESPERA_FIRMA_MS);
    expect(ordenes.slice(1)).toEqual([`ds puesto ${d.nombre}`]);
    expect(publicados.get(d.nombre)).toEqual([DS]);
    zonas.get(d.nombre)!.estado = 'active';
    await pasar(HORA);
    expect(estadoDe(d).estado).toBe('activo');
    await pasar(2 * DAY);
    expect(ordenes).toHaveLength(2);
  });

  it('en Cloudflare basta con la zona: el DS lo publica Cloudflare', async () => {
    const d = dominio('cloudflare');
    await pasar(0);
    zonas.get(d.nombre)!.estado = 'active';
    await pasar(DAY);
    expect(ordenes).toEqual([`firma active ${d.nombre}`]);
    expect(estadoDe(d).estado).toBe('activo');
  });

  it('los dominios se activan de uno en uno', async () => {
    dominio('cloudflare');
    dominio('dondominio');
    await pasar(0);
    expect(ordenes).toHaveLength(1);
    await pasar(ENTRE_ACTIVACIONES_MS / 2);
    expect(ordenes).toHaveLength(1);
    await pasar(ENTRE_ACTIVACIONES_MS);
    expect(ordenes.filter((o) => o.startsWith('firma'))).toHaveLength(2);
  });

  it('el segundo dominio de un registrador espera a que el primero esté activo', async () => {
    const uno = dominio('dondominio');
    dominio('dondominio');
    await pasar(0);
    await pasar(6 * HORA);
    expect(ordenes.filter((o) => o.startsWith('firma'))).toHaveLength(1);
    zonas.get(uno.nombre)!.estado = 'active';
    await pasar(HORA);
    expect(estadoDe(uno).estado).toBe('activo');
    await pasar(HORA);
    expect(ordenes.filter((o) => o.startsWith('firma'))).toHaveLength(2);
  });

  it('si el primero no termina en tres días se avisa una vez por semana', async () => {
    const d = dominio('cloudflare');
    await pasar(0);
    await pasar(2 * DAY);
    expect(avisos).toEqual([]);
    await pasar(DAY);
    await pasar(HORA);
    expect(avisos.map((a) => a.heading)).toEqual(['DNSSEC sin terminar']);
    await pasar(8 * DAY);
    expect(avisos).toHaveLength(2);
    zonas.get(d.nombre)!.estado = 'active';
    await pasar(HORA);
    expect(estadoDe(d).estado).toBe('activo');
    expect(negocioGet<{ a: number | null }>('SELECT dnssec_activando_at a FROM registros_dominio WHERE id = ?', d.id)!.a).toBeNull();
  });

  it('el primer día se comprueba cada hora, y después cada día', async () => {
    const d = dominio('cloudflare');
    await pasar(0);
    zonas.get(d.nombre)!.estado = 'active';
    await pasar(HORA);
    const mirado = () => negocioGet<{ t: number }>('SELECT dnssec_at AS t FROM registros_dominio WHERE id = ?', d.id)!.t;
    await pasar(HORA);
    expect(mirado()).toBe(ahora);
    await pasar(DAY);
    await pasar(HORA);
    expect(mirado()).toBe(ahora - HORA);
  });

  it('con el DNS en otro sitio no se firma, y si se cambió después se retira el DS', async () => {
    const d = dominio('dondominio');
    ns.set(d.nombre, ['ns1.otro.example', 'ns2.otro.example']);
    await pasar(0);
    expect(ordenes).toEqual([]);
    expect(estadoDe(d).estado).toBe('no_disponible');

    zonas.set(d.nombre, { estado: 'active', cambiado: new Date(ahora - DAY).toISOString() });
    publicados.set(d.nombre, [DS]);
    await pasar(2 * DAY);
    expect(ordenes).toEqual([`ds retirado ${d.nombre}`]);
  });

  it('un DS de otra configuración no se toca: se avisa una vez', async () => {
    const d = dominio('dondominio');
    publicados.set(d.nombre, [OTRO_DS]);
    await pasar(0);
    await pasar(2 * DAY);
    expect(ordenes).toEqual([]);
    expect(publicados.get(d.nombre)).toEqual([OTRO_DS]);
    expect(avisos.map((a) => a.heading)).toEqual(['DNSSEC por revisar']);
  });
});

describe('si algo falla', () => {
  it('un dominio que deja de validarse lo pierde, se avisa y no se activa ninguno más en una semana', async () => {
    const d = dominio('dondominio');
    zonas.set(d.nombre, { estado: 'pending', cambiado: new Date(ahora - DAY).toISOString() });
    rotos.add(d.nombre);
    await pasar(0);
    expect(ordenes).toEqual([`ds puesto ${d.nombre}`, `ds retirado ${d.nombre}`, `firma disabled ${d.nombre}`]);
    expect(estadoDe(d).activado).toBe(false);
    expect(avisos.map((a) => a.heading)).toEqual(['DNSSEC retirado']);
    const otro = dominio('cloudflare');
    await pasar(2 * DAY);
    expect(ordenes.some((o) => o.includes(otro.nombre))).toBe(false);
    await pasar(7 * DAY);
    expect(ordenes.at(-1)).toBe(`firma active ${otro.nombre}`);
  });

  it('un token sin permiso se avisa una vez, no una por dominio y día', async () => {
    dominio('cloudflare');
    dominio('cloudflare');
    cfStatus = 403;
    for (let i = 0; i < 4; i++) await pasar(DAY);
    expect(avisos.map((a) => a.heading)).toEqual(['DNSSEC sin aplicar']);
  });

  it('un corte de red no avisa, conserva el estado y se repite en una hora', async () => {
    const d = dominio('cloudflare');
    await pasar(0);
    sinRed = true;
    await pasar(HORA);
    expect(estadoDe(d).estado).toBe('activando');
    sinRed = false;
    zonas.get(d.nombre)!.estado = 'active';
    await pasar(HORA / 2);
    expect(estadoDe(d).estado).toBe('activando');
    await pasar(HORA);
    expect(estadoDe(d).estado).toBe('activo');
    expect(avisos).toEqual([]);
  });
});

describe('quitar', () => {
  const activo = (registrador: 'cloudflare' | 'dondominio') => {
    const d = dominio(registrador);
    zonas.set(d.nombre, { estado: 'active', cambiado: new Date(ahora - DAY).toISOString() });
    if (registrador === 'dondominio') publicados.set(d.nombre, [DS]);
    negocioRun("UPDATE registros_dominio SET dnssec_estado = 'activo' WHERE id = ?", d.id);
    return d;
  };

  it('lo decide el cliente: primero el DS y después la firma, y puede volver a ponerlo', async () => {
    const d = activo('dondominio');
    expect(elegirDnssec(d.ws, d.id, false)!.dominio.dnssec).toEqual({ activado: false, estado: 'desactivando' });
    await pasar(0);
    expect(ordenes).toEqual([`ds retirado ${d.nombre}`, `firma disabled ${d.nombre}`]);
    await pasar(HORA);
    expect(estadoDe(d)).toEqual({ activado: false, estado: 'desactivado' });
    await pasar(5 * DAY);
    expect(ordenes).toHaveLength(2);
    elegirDnssec(d.ws, d.id, true);
    await pasar(0);
    expect(ordenes.at(-1)).toBe(`firma active ${d.nombre}`);
  });

  it('nadie cambia el dominio de otra cuenta', () => {
    const d = activo('cloudflare');
    expect(elegirDnssec(createWorkspaceRow('Ajena').id, d.id, false)).toBeNull();
    expect(estadoDe(d).activado).toBe(true);
  });

  it('se retira antes de entregar el código de traslado', async () => {
    const d = activo('dondominio');
    expect(await prepararSalidaDnssec(d.nombre)).toBe(true);
    expect(publicados.get(d.nombre)).toEqual([]);
    const nunca = dominio('dondominio');
    expect(await prepararSalidaDnssec(nunca.nombre)).toBe(false);
    expect(negocioGet<{ q: number }>('SELECT dnssec_quiere q FROM registros_dominio WHERE id = ?', nunca.id)!.q).toBe(0);
  });

  it('un dominio cuyo titular ya no tiene servicios lo pierde con tiempo para trasladarlo', async () => {
    const d = activo('cloudflare');
    negocioRun("UPDATE registros_dominio SET titular_correo = 'titular@cliente.test' WHERE id = ?", d.id);
    await pasar(0);
    expect(ordenes).toEqual([`firma disabled ${d.nombre}`]);
  });
});
