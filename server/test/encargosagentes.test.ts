/**
 * El alta de un encargo web con la clave de los agentes: qué presupuestos se
 * ofrecen, qué se rechaza (siempre con la misma respuesta) y qué se devuelve.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { crearClaveAgentes } from '../src/agentesauth';
import { buildApp } from '../src/app';
import { abrirEncargosPendientes, presupuestosSinEncargo } from '../src/encargosagentes';
import { closeDb, createProduct, createWorkspaceRow, initDb, negocioAll, negocioGet, negocioRun } from '../src/db';
import type { ProductCategory } from '../src/types';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DIA = 86_400_000;
let app: FastifyInstance;
let agente: Record<string, string>;
let cuenta = '';
let n = 0;
const productos: Partial<Record<ProductCategory, string>> = {};

async function pedir(method: 'GET' | 'POST', payload?: object): Promise<{ status: number; json: Json; texto: string }> {
  const r = await app.inject({ method, url: '/api/agentes/encargos', headers: agente, payload });
  return { status: r.statusCode, json: r.json(), texto: r.body };
}

const abrir = (quoteId: string, tipo = 'web', extra: object = {}) => pedir('POST', { quoteId, tipo, rasgos: [], ...extra });

const linea = (categoria: ProductCategory, extra: object = {}) => ({
  id: `l${++n}`, label: 'Línea secreta', qty: 1, unitCents: 1000, taxRate: 21, period: 'once', productId: productos[categoria], ...extra,
});

function presupuesto(lineas: object[], datos: { status?: string; aceptado?: number } = {}): string {
  const id = `quo_${++n}`;
  negocioRun(
    `INSERT INTO quotes (id, number, status, customer_name, title, workspace_id, lines, accepted_at, created_at, updated_at)
     VALUES (?, ?, ?, 'Clínica Secreta SL', 'Web de Clínica Secreta', ?, ?, ?, ?, ?)`,
    id, `P-${n}`, datos.status ?? 'accepted', cuenta, JSON.stringify(lineas), datos.aceptado ?? Date.now(), Date.now(), Date.now(),
  );
  return id;
}

const ofrecidos = async (): Promise<Record<string, string[]>> =>
  Object.fromEntries((await pedir('GET')).json.presupuestos.map((p: Json) => [p.id, p.tipos]));

beforeAll(async () => {
  initDb();
  cuenta = createWorkspaceRow('Clínica Secreta SL', {}).id;
  for (const c of ['web', 'app', 'ia', 'custom'] as const) productos[c] = createProduct({ name: `Producto ${c}`, category: c }).id;
  agente = { authorization: `Bearer ${crearClaveAgentes({ name: 'PRUEBA', projectId: null, dominio: null, createdBy: null }).secret}` };
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

it('ofrece los aceptados sin encargo, con los tipos que admite lo que se ha comprado', async () => {
  const web = presupuesto([linea('web'), linea('custom')]);
  const citas = presupuesto([linea('app')]);
  const asistente = presupuesto([linea('ia')]);
  const automatica = { provision: { kind: 'web' } };
  const paginaConCitas = presupuesto([linea('web', automatica), linea('app')]);
  const fuera = [
    presupuesto([linea('custom', { provision: { kind: 'mail' } })]), // solo correo
    presupuesto([linea('web', automatica), linea('web')]), // la hace el alta automática
    presupuesto([linea('web', { period: 'yearly' })]), // una renovación
    presupuesto([linea('web', { productId: null })]), // escrita a mano, sin producto
    presupuesto([linea('web')], { status: 'sent' }),
    presupuesto([linea('web')], { aceptado: Date.now() - 200 * DIA }),
  ];

  const lista = await ofrecidos();
  expect(lista[web]).toEqual(['web', 'reservas', 'asistente', 'listado']);
  expect(lista[citas]).toEqual(['reservas', 'aplicacion']);
  expect(lista[asistente]).toEqual(['asistente']);
  expect(lista[paginaConCitas]).toEqual(['reservas', 'aplicacion']);
  for (const id of fuera) expect(lista[id], id).toBeUndefined();

  const r = await pedir('GET');
  expect(Object.keys(r.json.presupuestos[0]).sort()).toEqual(['aceptado', 'id', 'tipos']);
  expect(r.texto).not.toMatch(/secreta/i);
});

it('abre el encargo con el título de Skyway y sin decir de quién es', async () => {
  const q = presupuesto([linea('web')]);
  const r = await abrir(q, 'reservas', { rasgos: ['reservas', 'datos_personales'] });
  expect(r.status).toBe(201);
  expect(r.json.encargo).toMatchObject({ titulo: 'Web con reservas', tipo: 'reservas', etapa: 'ficha', rasgos: ['reservas', 'datos_personales'] });
  expect(r.json.encargo).not.toHaveProperty('presupuesto');
  expect(r.texto).not.toMatch(/secreta/i);
  expect(r.texto).not.toContain(cuenta);

  expect((await ofrecidos())[q]).toBeUndefined();
  const { id } = r.json.encargo;
  expect(negocioGet('SELECT actor, action, detail FROM audit_log WHERE target_id = ?', id)).toMatchObject({ action: 'encargo_web_creado', detail: 'Web con reservas' });
  expect(negocioGet('SELECT tipo, actor FROM encargos_web_eventos WHERE encargo_id = ?', id)).toEqual({ tipo: 'creado', actor: 'agentes:PRUEBA' });
});

it('el tipo pone sus rasgos aunque falten: con ellos revisan Ciberseguridad y Legal', async () => {
  for (const [tipo, rasgo] of [['reservas', 'reservas'], ['asistente', 'ia']]) {
    const { encargo } = (await abrir(presupuesto([linea('web')]), tipo)).json;
    expect(encargo.rasgos).toEqual([rasgo]);
    expect(encargo.controlesExigidos).toEqual(expect.arrayContaining(['ciberseguridad', 'legal']));
  }
});

it('todo lo que no se puede abrir responde lo mismo', async () => {
  const conEncargo = presupuesto([linea('web')]);
  await abrir(conEncargo);
  const casos: [string, string][] = [
    ['quo_no_existe', 'web'],
    [presupuesto([linea('web')], { status: 'sent' }), 'web'],
    [presupuesto([linea('ia')]), 'web'],
    [presupuesto([linea('custom')]), 'web'],
    [conEncargo, 'web'],
  ];
  const respuestas = new Set<string>();
  for (const [id, tipo] of casos) {
    const r = await abrir(id, tipo);
    respuestas.add(`${r.status} ${r.texto}`);
  }
  expect(respuestas.size).toBe(1);
  expect([...respuestas][0]).toContain('409 ');
  expect([...respuestas][0]).toContain('sin_encargo_posible');
});

it('dos altas a la vez crean un solo encargo', async () => {
  const q = presupuesto([linea('web')]);
  const r = await Promise.all([abrir(q), abrir(q), abrir(q)]);
  expect(r.map((x) => x.status).sort()).toEqual([201, 409, 409]);
  expect(negocioAll('SELECT id FROM encargos_web WHERE quote_id = ?', q)).toHaveLength(1);
});

it('no admite un título ni ningún otro campo de texto', async () => {
  const q = presupuesto([linea('web')]);
  for (const extra of [{ titulo: 'Clínica Secreta' }, { nota: 'x' }, { tipo: 'otro' }, { rasgos: ['otro'] }]) {
    const r = await abrir(q, 'web', extra);
    expect([r.status, r.json.code], JSON.stringify(extra)).toEqual([400, 'validation']);
  }
  expect((await ofrecidos())[q]).toBeDefined();
});

it('el planificador abre cada encargo pendiente una sola vez, con datos_personales, y salta las cuentas suprimidas', () => {
  negocioRun('DELETE FROM encargos_web_eventos');
  negocioRun('DELETE FROM encargos_web');
  negocioRun('DELETE FROM quotes');
  const web = presupuesto([linea('web')]);
  const citas = presupuesto([linea('web'), linea('app'), linea('ia')]);
  const sinCobro = presupuesto([linea('web')]);
  const antiguo = presupuesto([linea('web')], { aceptado: Date.UTC(2026, 11, 1) });
  const suspendida = presupuesto([linea('web')]);
  const parada = createWorkspaceRow('Parada SL', {}).id;
  negocioRun("UPDATE workspaces SET status = 'suspended' WHERE id = ?", parada);
  negocioRun('UPDATE quotes SET workspace_id = ? WHERE id = ?', parada, suspendida);
  const borrada = presupuesto([linea('web')]);
  const otra = createWorkspaceRow('Baja SL', {}).id;
  negocioRun('UPDATE quotes SET workspace_id = ? WHERE id = ?', otra, borrada);
  negocioRun("INSERT INTO supresiones (id, workspace_id, estado, nombre, via, entrega, pedida_por, created_at) VALUES ('sup_1', ?, 'hecha', 'Baja', 'fin_contrato', 'ninguna', 'sistema', ?)", otra, Date.now());

  negocioRun('UPDATE quotes SET paid_at = ? WHERE id <> ?', Date.now(), sinCobro);
  expect(abrirEncargosPendientes()).toBe(2);
  expect(abrirEncargosPendientes()).toBe(0);
  expect(presupuestosSinEncargo().map((x) => x.presupuesto.id).sort()).toEqual([sinCobro, antiguo, suspendida].sort());

  const de = (q: string) => negocioGet<{ tipo: string; rasgos: string; etapa: string }>('SELECT tipo, rasgos, etapa FROM encargos_web WHERE quote_id = ?', q);
  expect(de(web)).toMatchObject({ tipo: 'web', etapa: 'ficha' });
  expect(JSON.parse(de(web)!.rasgos)).toEqual(['datos_personales']);
  expect(de(citas)!.tipo).toBe('reservas');
  expect(JSON.parse(de(citas)!.rasgos).sort()).toEqual(['datos_personales', 'ia', 'reservas']);
  expect(de(borrada)).toBeUndefined();
});
