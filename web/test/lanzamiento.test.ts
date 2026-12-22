import { describe, expect, it } from 'vitest';
import {
  agruparPorCategoria,
  agruparPorServicio,
  cobroDe,
  enSuServicio,
  borradorProvision,
  provisionDeBorrador,
  avisoYaTiene,
  cuerpoLanzamiento,
  erroresDelServidor,
  estadoInicial,
  fmtCapacidad,
  lineasParaTotales,
  planDeActivacion,
  ponerCantidad,
  ponerPrecio,
  productosDeSolicitud,
  productosLanzables,
  resumenCondiciones,
  textoActiva,
  traducirPlanCorreo,
  validarLanzamiento,
  type EstadoLanzamiento,
  type WorkspaceServices,
} from '../src/lanzamiento';
import type { Product } from '../src/types';

function producto(p: Partial<Product> & { id: string }): Product {
  return {
    name: p.id,
    slug: p.id,
    category: 'web',
    billing_model: 'flat_one_off',
    price_cents: 10000,
    currency: 'EUR',
    interval: 'one_off',
    unit: '',
    unit_size: 1,
    meter: null,
    tier_mode: null,
    tax_rate: 21,
    irpf_rate: 0,
    tax_exempt: 0,
    modules: [],
    description: null,
    active: 1,
    archived: 0,
    in_use: false,
    tiers: [],
    created_at: 0,
    provision: { kind: 'none' },
    portal_offer: 0,
    ...p,
  };
}

const web = producto({ id: 'web', name: 'Web corporativa', price_cents: 90000 });
const hosting = producto({
  id: 'host',
  name: 'Hosting Pro',
  category: 'hosting',
  billing_model: 'subscription',
  interval: 'monthly',
  price_cents: 2500,
  provision: { kind: 'hosting_plan', planId: 'pl1' },
});
const ram = producto({
  id: 'ram',
  name: 'Memoria extra',
  category: 'hosting',
  billing_model: 'subscription',
  interval: 'monthly',
  price_cents: 500,
  provision: { kind: 'resources', memoryMb: 1024, cpuCores: 0.5 },
});
const correo = producto({ id: 'mail', name: 'Correo', category: 'custom', billing_model: 'subscription', interval: 'yearly', price_cents: 6000, provision: { kind: 'mail', mailPlanId: 'pln_2' } });
const ia = producto({ id: 'ia', name: 'IA', category: 'ia', billing_model: 'subscription', interval: 'monthly', price_cents: 2000, provision: { kind: 'ai', budgetCentsMonth: 2000 } });
const medido = producto({ id: 'med', billing_model: 'metered', interval: 'metered' });
const archivado = producto({ id: 'arch', archived: 1 });
const PRODUCTOS = [web, hosting, ram, correo, ia];

const ctx = { plans: [{ id: 'pl1', name: 'Pro' }], mailPlans: [{ id: 'pln_2', name: 'Pyme' }], currency: 'EUR' };

function servicios(p: Partial<WorkspaceServices> = {}): WorkspaceServices {
  return {
    account: { id: 'w1', name: 'Acme', status: 'active', planId: null, planName: null },
    quota: { cpuCores: 1, memoryMb: 1024, diskMb: 10240, maxProjects: 2, maxServices: 5, maxMembers: 2 },
    usage: { projects: 0, services: 0, members: 1, cpuCores: 0, memoryMb: 0, diskMb: 0 },
    subscriptions: [],
    mrrCents: 0,
    currency: 'EUR',
    mail: { configured: true, clientId: null, plan: null, mailboxes: 0, maxMailboxes: 0, domains: 0 },
    ai: { enabled: false, budgetCentsMonth: null, spendCentsCycle: 0, liveKeys: 0, maxKeys: 3 },
    openQuotes: [],
    pendingJobs: 0,
    ...p,
  };
}

function conLineas(e: EstadoLanzamiento, ...ids: string[]): EstadoLanzamiento {
  let el = e.elecciones;
  for (const id of ids) el = ponerCantidad(el, id, 1);
  return { ...e, elecciones: el };
}

describe('catálogo', () => {
  it('solo deja lanzar productos activos de precio fijo', () => {
    expect(productosLanzables([web, medido, archivado, producto({ id: 'off', active: 0 })]).map((p) => p.id)).toEqual(['web']);
  });

  it('agrupa por categoría en un orden estable y alfabético dentro', () => {
    const g = agruparPorCategoria([ram, web, hosting, correo]);
    expect(g.map((x) => x.cat)).toEqual(['web', 'hosting', 'custom']);
    expect(g[1].servicios.map((s) => s.nombre)).toEqual(['Hosting Pro', 'Memoria extra']);
  });

  it('junta el pago único y las cuotas de un servicio, en ese orden, y deja sueltos los demás', () => {
    const cuota = { billing_model: 'subscription', category: 'correo', service_group: 'Solo correo Negocio' } as const;
    const buzon = producto({ id: 'buzon', name: 'Solo correo Negocio: buzón al año', ...cuota, interval: 'yearly', unit: 'buzón' });
    const mes = producto({ id: 'mes', name: 'Solo correo Negocio: cuota', ...cuota, interval: 'monthly' });
    const alta = producto({ id: 'alta', name: 'Solo correo Negocio: alta', category: 'correo', service_group: 'Solo correo Negocio' });
    const extra = producto({ id: 'extra', name: 'Buzón adicional', category: 'correo', billing_model: 'subscription', interval: 'yearly' });
    const s = agruparPorServicio([buzon, extra, mes, alta]);
    expect(s.map((x) => [x.nombre, x.items.map((p) => p.id)])).toEqual([
      ['Buzón adicional', ['extra']],
      ['Solo correo Negocio', ['alta', 'mes', 'buzon']],
    ]);
  });
});

describe('enSuServicio', () => {
  const cuota = { billing_model: 'subscription', interval: 'yearly', unit: 'buzón', category: 'correo' } as const;
  it('dentro de su servicio se dice cómo se cobra; si dos se cobran igual, cada uno con su nombre', () => {
    const alta = producto({ id: 'a', name: 'Solo correo Negocio: alta', service_group: 'Solo correo Negocio', price_cents: 7900 });
    const buzon = producto({ id: 'b', name: 'Solo correo Negocio: buzón al año', service_group: 'Solo correo Negocio', ...cuota, price_cents: 2500 });
    const dos = producto({ id: 'c', name: 'Buzón adicional de 2 GB', service_group: 'Buzón adicional', ...cuota, price_cents: 600 });
    const cinco = producto({ id: 'd', name: 'Buzón adicional de 5 GB', service_group: 'Buzón adicional', ...cuota, price_cents: 1200 });
    const suelto = producto({ id: 'e', name: 'Página adicional', price_cents: 4900 });
    const lineas = agruparPorServicio([cinco, buzon, suelto, alta, dos]).flatMap((s) => s.items.map((p) => Object.values(enSuServicio(p, s)).join(' · ').replace(/\u00a0/g, ' ')));
    expect(lineas).toEqual([
      'Buzón adicional de 2 GB · 6,00 € al año',
      'Buzón adicional de 5 GB · 12,00 € al año',
      'Página adicional · 49,00 € pago único',
      'Solo correo Negocio · Pago único · 79,00 €',
      'Solo correo Negocio · Cuota anual por buzón · 25,00 €',
    ]);
  });
});

describe('cobroDe', () => {
  it('dice cómo se cobra; «mes» y «año» son la periodicidad, no una unidad', () => {
    expect(cobroDe({ billing_model: 'flat_one_off', interval: 'one_off', unit: 'hora' })).toBe('Pago único');
    expect(cobroDe({ billing_model: 'subscription', interval: 'yearly', unit: 'buzón' })).toBe('Cuota anual por buzón');
    expect(cobroDe({ billing_model: 'subscription', interval: 'monthly', unit: 'mes' })).toBe('Cuota mensual');
    expect(cobroDe({ billing_model: 'subscription', interval: 'yearly', unit: '' })).toBe('Cuota anual');
    expect(cobroDe({ billing_model: 'metered', interval: 'metered', unit: '1M tokens' })).toBe('Por uso');
    expect(cobroDe({ billing_model: 'tiered', interval: 'metered', unit: '' })).toBe('Por tramos');
  });
});

describe('textoActiva', () => {
  it('dice qué activa cada tipo, multiplicado por la cantidad', () => {
    expect(textoActiva({ kind: 'none' }, 1, ctx)).toBeNull();
    expect(textoActiva({ kind: 'hosting_plan', planId: 'pl1' }, 1, ctx)).toBe('Asigna el plan «Pro»');
    expect(textoActiva({ kind: 'resources', memoryMb: 1024, cpuCores: 0.5 }, 2, ctx)).toBe('Añade 1 núcleo de CPU y 2 GB de memoria');
    expect(textoActiva({ kind: 'resources', projects: 1, services: 3, members: 1 }, 1, ctx)).toBe('Añade 1 proyecto, 3 servicios y 1 usuario');
    expect(textoActiva({ kind: 'mail', mailPlanId: 'pln_2' }, 1, ctx)).toBe('Activa el correo (plan «Pyme»)');
    expect(textoActiva({ kind: 'mail' }, 1, ctx)).toBe('Activa el correo (plan por defecto de Mailway)');
    expect(textoActiva({ kind: 'ai', budgetCentsMonth: 2000 }, 1, ctx)).toMatch(/^Activa la IA con 20,00\s€ de tope al mes$/);
    expect(textoActiva({ kind: 'ai', budgetCentsMonth: null }, 3, ctx)).toBe('Activa la IA');
  });

  it('sin el nombre del plan de correo, enseña su id; un plan de hosting borrado se dice', () => {
    expect(textoActiva({ kind: 'mail', mailPlanId: 'pln_9' }, 1, ctx)).toBe('Activa el correo (plan «pln_9»)');
    expect(textoActiva({ kind: 'hosting_plan', planId: 'x' }, 1, ctx)).toMatch(/ya no existe/);
  });

  it('formatea memoria y disco en GB cuando llegan', () => {
    expect(fmtCapacidad(512)).toBe('512 MB');
    expect(fmtCapacidad(1536)).toBe('1,5 GB');
    expect(fmtCapacidad(10240)).toBe('10 GB');
  });
});

describe('avisoYaTiene', () => {
  it('avisa del correo ya activo, del mismo plan y de la IA encendida', () => {
    expect(avisoYaTiene({ kind: 'mail' }, servicios())).toBeNull();
    expect(avisoYaTiene({ kind: 'mail' }, servicios({ mail: { configured: true, clientId: 'c1', plan: 'Pyme', mailboxes: 1, maxMailboxes: 5, domains: 1 } }))).toBe(
      'La cuenta ya tiene el correo activo (plan «Pyme»).',
    );
    const conPlan = servicios({ account: { id: 'w1', name: 'Acme', status: 'active', planId: 'pl1', planName: 'Pro' } });
    expect(avisoYaTiene({ kind: 'hosting_plan', planId: 'pl1' }, conPlan)).toBe('La cuenta ya tiene este plan.');
    expect(avisoYaTiene({ kind: 'hosting_plan', planId: 'pl2' }, conPlan)).toBe('Sustituye el plan actual («Pro»).');
    const conIa = servicios({ ai: { enabled: true, budgetCentsMonth: 1000, spendCentsCycle: 0, liveKeys: 0, maxKeys: 3 } });
    expect(avisoYaTiene({ kind: 'ai', budgetCentsMonth: 500 }, conIa)).toMatch(/se suma a su tope/);
    expect(avisoYaTiene({ kind: 'resources', memoryMb: 1 }, conIa)).toBeNull();
    expect(avisoYaTiene({ kind: 'mail' }, null)).toBeNull();
  });
});

describe('traducirPlanCorreo', () => {
  it('cambia el id del plan por su nombre si se conoce', () => {
    expect(traducirPlanCorreo('Activa el correo con el plan pln_2 de Mailway.', ctx.mailPlans)).toBe('Activa el correo con el plan «Pyme» de Mailway.');
    expect(traducirPlanCorreo('Activa el correo con el plan pln_7 de Mailway.', ctx.mailPlans)).toBe('Activa el correo con el plan pln_7 de Mailway.');
    expect(traducirPlanCorreo('Activa el correo con el plan pln_2 de Mailway.', [])).toBe('Activa el correo con el plan pln_2 de Mailway.');
  });
});

describe('elecciones', () => {
  it('la cantidad se acota y 0 quita el producto; el precio retocado se conserva', () => {
    let el = ponerCantidad({}, 'web', 2);
    el = ponerPrecio(el, 'web', '800');
    el = ponerCantidad(el, 'web', 3);
    expect(el.web).toEqual({ qty: 3, precio: '800' });
    expect(ponerCantidad(el, 'web', 5000).web.qty).toBe(999);
    expect(ponerCantidad(el, 'web', 0)).toEqual({});
    expect(ponerPrecio({}, 'x', '1')).toEqual({});
  });
});

describe('lineasParaTotales', () => {
  it('las del catálogo van con su producto y sin IVA; las libres, con el suyo; lo ilegible se omite', () => {
    let e = conLineas(estadoInicial('2099-01-01'), 'web', 'host');
    e = { ...e, elecciones: ponerPrecio(e.elecciones, 'web', '750,50') };
    e.libres = [
      { id: 'l1', label: 'Formación', qty: '2', precio: '60', taxRate: '21', period: 'once' },
      { id: 'l2', label: '', qty: '1', precio: '10', taxRate: '21', period: 'once' },
    ];
    const lines = lineasParaTotales(e, PRODUCTOS);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ productId: 'web', unitCents: 75050, period: 'once', qty: 1 });
    expect(lines[0].taxRate).toBeUndefined();
    expect(lines[1]).toMatchObject({ productId: 'host', period: 'monthly', unitCents: 2500 });
    expect(lines[2]).toMatchObject({ id: 'l1', taxRate: 21, unitCents: 6000, qty: 2 });
  });
});

describe('validarLanzamiento', () => {
  const hoy = new Date(2026, 11, 18).getTime();

  it('cliente nuevo: nombre y correo obligatorios; al menos una línea', () => {
    const err = validarLanzamiento(estadoInicial('2026-12-31'), PRODUCTOS, hoy);
    expect(err['customer.name']).toBeTruthy();
    expect(err['customer.email']).toBeTruthy();
    expect(err.items).toBeTruthy();
  });

  it('cliente existente: exige la cuenta, no los datos del cliente nuevo', () => {
    const e = conLineas({ ...estadoInicial('2026-12-31'), modo: 'existente' }, 'web');
    const err = validarLanzamiento(e, PRODUCTOS, hoy);
    expect(err).toEqual({ workspaceId: 'Elige la cuenta del cliente.' });
  });

  it('marca precio retocado ilegible, líneas libres incompletas, porcentajes y fecha pasada', () => {
    let e = conLineas(estadoInicial('2026-12-01'), 'web');
    e = { ...e, cliente: { ...e.cliente, name: 'Acme', email: 'no-es-correo' }, elecciones: ponerPrecio(e.elecciones, 'web', 'abc') };
    e.libres = [{ id: 'l1', label: '', qty: '0', precio: 'x', taxRate: '120', period: 'once' }];
    e.condiciones = { ...e.condiciones, discountPct: '150', depositPct: '-1' };
    const err = validarLanzamiento(e, PRODUCTOS, hoy);
    expect(Object.keys(err).sort()).toEqual(
      ['customer.email', 'depositPct', 'discountPct', 'item.web', 'libre.l1.label', 'libre.l1.precio', 'libre.l1.qty', 'libre.l1.taxRate', 'validUntil'].sort(),
    );
  });

  it('un lanzamiento completo no tiene errores', () => {
    let e = conLineas(estadoInicial('2026-12-31'), 'web');
    e = { ...e, cliente: { ...e.cliente, name: 'Acme', email: 'ana@acme.es' } };
    expect(validarLanzamiento(e, PRODUCTOS, hoy)).toEqual({});
  });
});

describe('cuerpoLanzamiento', () => {
  it('cliente nuevo en borrador: datos sin vacíos, productos y precio solo si se retoca', () => {
    let e = conLineas(estadoInicial('2026-12-31'), 'web', 'host');
    e = {
      ...e,
      cliente: { ...e.cliente, name: ' Acme ', email: 'ana@acme.es', phone: '  ' },
      elecciones: ponerPrecio(ponerPrecio(e.elecciones, 'web', '800'), 'host', '25'),
    };
    const b = cuerpoLanzamiento(e, PRODUCTOS, 'draft');
    expect(b.workspaceId).toBeUndefined();
    expect(b.customer).toEqual({ name: 'Acme', email: 'ana@acme.es', contactName: undefined, phone: undefined, taxId: undefined, address: undefined, country: 'ES' });
    expect(b.items).toEqual([{ productId: 'web', qty: 1, unitCents: 80000 }, { productId: 'host', qty: 1 }]);
    expect(b.extraLines).toBeUndefined();
    expect(b.mode).toBe('draft');
    expect(b.discountPct).toBe(0);
    expect(b.depositPct).toBe(100);
    expect(typeof b.validUntil).toBe('number');
    expect(b.acceptedBy).toBeUndefined();
  });

  it('cuenta existente con «Activar ya»: cuenta, líneas libres y aceptación', () => {
    let e = conLineas({ ...estadoInicial(''), modo: 'existente', workspaceId: 'w1' }, 'ram');
    e = { ...e, elecciones: ponerCantidad(e.elecciones, 'ram', 2) };
    e.libres = [{ id: 'l1', label: 'Migración', qty: '1', precio: '120', taxRate: '21', period: 'once' }];
    e.condiciones = { ...e.condiciones, title: 'Más memoria', recurringStart: 'manual', notesInternal: ' llamada ' };
    const b = cuerpoLanzamiento(e, PRODUCTOS, 'activate', { acceptedBy: 'Ana', note: '' });
    expect(b.workspaceId).toBe('w1');
    expect(b.customer).toBeUndefined();
    expect(b.items).toEqual([{ productId: 'ram', qty: 2 }]);
    expect(b.extraLines).toEqual([{ id: 'l1', label: 'Migración', qty: 1, unitCents: 12000, taxRate: 21, period: 'once' }]);
    expect(b.title).toBe('Más memoria');
    expect(b.notesInternal).toBe('llamada');
    expect(b.recurringStart).toBe('manual');
    expect(b.validUntil).toBeNull();
    expect(b.acceptedBy).toBe('Ana');
    expect(b.note).toBeUndefined();
  });
});

describe('erroresDelServidor', () => {
  it('lleva items.N y extraLines.N a su producto y a su línea', () => {
    let e = conLineas(estadoInicial(''), 'web', 'mail');
    e.libres = [{ id: 'l9', label: 'Extra', qty: '1', precio: '5', taxRate: '21', period: 'once' }];
    const out = erroresDelServidor(
      { 'items.1.productId': 'No está activo', 'extraLines.0.unitCents': 'Demasiado', 'customer.email': 'No válido', 'items.7.productId': '?' },
      e,
      PRODUCTOS,
    );
    expect(out).toEqual({ 'item.mail': 'No está activo', 'libre.l9.precio': 'Demasiado', 'customer.email': 'No válido', items: '?' });
  });
});

describe('planDeActivacion', () => {
  it('solo lo que activa algo, con el aviso de lo que la cuenta ya tiene', () => {
    let e = conLineas({ ...estadoInicial(''), modo: 'existente', workspaceId: 'w1' }, 'web', 'mail', 'ia');
    e = { ...e, elecciones: ponerCantidad(e.elecciones, 'ia', 2) };
    const s = servicios({ mail: { configured: true, clientId: 'c1', plan: null, mailboxes: 0, maxMailboxes: 5, domains: 0 } });
    const plan = planDeActivacion(e, PRODUCTOS, ctx, s);
    expect(plan.map((a) => a.productId)).toEqual(['mail', 'ia']);
    expect(plan[0].aviso).toBe('La cuenta ya tiene el correo activo.');
    expect(plan[1].texto).toMatch(/40,00/);
    expect(plan[1].aviso).toBeNull();
  });

  it('con cliente nuevo no hay avisos', () => {
    const e = conLineas(estadoInicial(''), 'mail');
    expect(planDeActivacion(e, PRODUCTOS, ctx, servicios({ mail: { configured: true, clientId: 'c1', plan: null, mailboxes: 0, maxMailboxes: 0, domains: 0 } }))[0].aviso).toBeNull();
  });
});

describe('resumenCondiciones', () => {
  it('título por defecto según el cliente y solo lo que no es lo normal', () => {
    const c = estadoInicial('').condiciones;
    // Por defecto, las cuotas y los servicios empiezan al cobrar.
    expect(c.recurringStart).toBe('on_payment');
    expect(resumenCondiciones(c, 'nuevo')).toBe('Alta de servicios · servicios al cobrar');
    expect(resumenCondiciones(estadoInicial('', '', 'on_accept').condiciones, 'nuevo')).toBe('Alta de servicios · servicios al aceptar');
    expect(resumenCondiciones({ ...c, discountPct: '10', depositPct: '50', recurringStart: 'manual' }, 'existente')).toBe(
      'Ampliación de servicios · 10 % de descuento · anticipo del 50 % · servicios cuando los actives',
    );
  });
});

describe('productosDeSolicitud', () => {
  it('lee la lista de JSON de meta.items y descarta lo que no entiende', () => {
    const meta = {
      items: ['{"productId":"p1","name":"Memoria extra","qty":2}', 'no es json', '{"productId":"","qty":1}', '{"productId":"p2","qty":"3"}', '{"productId":"p3","qty":0}'],
      otro: 'x',
    };
    expect(productosDeSolicitud(meta)).toEqual([
      { productId: 'p1', name: 'Memoria extra', qty: 2 },
      { productId: 'p2', name: 'p2', qty: 3 },
    ]);
  });

  it('admite también un único texto con la lista entera, y nada si no hay', () => {
    expect(productosDeSolicitud({ items: '[{"productId":"p1","name":"IA","qty":1}]' })).toEqual([{ productId: 'p1', name: 'IA', qty: 1 }]);
    expect(productosDeSolicitud({})).toEqual([]);
    expect(productosDeSolicitud(null)).toEqual([]);
  });
});

describe('bloque «Al contratarlo» del catálogo', () => {
  it('ida y vuelta: lo guardado se vuelve a leer igual', () => {
    const casos = [
      { kind: 'none' },
      { kind: 'hosting_plan', planId: 'pl1' },
      { kind: 'resources', cpuCores: 0.5, memoryMb: 2048, diskMb: 10240, projects: 2 },
      { kind: 'mail', mailPlanId: 'pln_2' },
      { kind: 'mail', mailPlanId: null },
      { kind: 'ai', budgetCentsMonth: 2000 },
      { kind: 'ai', budgetCentsMonth: null },
    ] as const;
    for (const p of casos) {
      const r = provisionDeBorrador(borradorProvision(p));
      expect(r.errores).toEqual({});
      expect(r.provision).toEqual(p);
    }
  });

  it('memoria y disco se escriben en GB y viajan en MB', () => {
    const b = { ...borradorProvision({ kind: 'resources' }), memoryGb: '1,5', diskGb: '20' };
    expect(provisionDeBorrador(b).provision).toEqual({ kind: 'resources', memoryMb: 1536, diskMb: 20480 });
    expect(borradorProvision({ kind: 'resources', memoryMb: 1536 }).memoryGb).toBe('1,5');
  });

  it('marca lo que no vale: plan sin elegir, recursos vacíos o no enteros, tope ilegible', () => {
    expect(provisionDeBorrador(borradorProvision({ kind: 'hosting_plan', planId: '' })).errores).toEqual({ planId: 'Elige el plan.' });
    expect(provisionDeBorrador(borradorProvision({ kind: 'resources' })).errores).toEqual({ resources: 'Indica al menos un recurso que ampliar.' });
    expect(provisionDeBorrador({ ...borradorProvision({ kind: 'resources' }), projects: '1,5', cpuCores: '-1' }).errores).toEqual({
      projects: 'Un número entero.',
      cpuCores: 'Entre 0 y 512.',
    });
    expect(provisionDeBorrador({ ...borradorProvision({ kind: 'ai' }), aiBudget: 'mucho' }).errores).toEqual({ aiBudget: 'Importe no válido.' });
  });
});
