import { describe, expect, it } from 'vitest';
import {
  FacturaContable,
  ResumenContable,
  contarPorEstado,
  destinoAncla,
  diasDeCalendario,
  estadoFactura,
  filtrarFacturas,
  filtroDe,
  formatearIban,
  hitosImpago,
  ibanValido,
  importesDeCobro,
  ordenarCobros,
  paraHacer,
  pestanaDe,
  rutaContabilidad,
  textoVencimiento,
  totalDe,
} from '../src/components/contabilidad/contabilidad';
import type { CorreoAjustes } from '../src/plataforma';
import type { BillingProfileResponse } from '../src/types';

const DIA = 86_400_000;
// Mediodía de un día cualquiera: lejos de la medianoche, para que la zona horaria no mueva las cuentas.
const AHORA = new Date(2026, 11, 18, 12, 0, 0).getTime();

function factura(parcial: Partial<FacturaContable>): FacturaContable {
  return {
    id: 'inv_1',
    number: 'FRA-2026-0001',
    invoice_type: 'normal',
    workspace_id: 'ws_1',
    workspace_name: 'Alfa',
    client_tax_id: 'B12345678',
    status: 'issued',
    currency: 'EUR',
    subtotal_cents: 10000,
    tax_cents: 2100,
    irpf_cents: 0,
    total_cents: 12100,
    payment_method: null,
    period_start: AHORA - 30 * DIA,
    period_end: AHORA,
    issued_at: AHORA - 5 * DIA,
    paid_at: null,
    effective_due_at: AHORA + 25 * DIA,
    overdue: false,
    ...parcial,
  };
}

const totales = { invoiced: 0, paid: 0, pending: 0, draft: 0, void: 0, count: 0, draftCount: 0, pendingCount: 0, overdue: 0, overdueCount: 0, monthInvoiced: 0, monthPaid: 0 };

function resumen(parcial: Partial<typeof totales>, otras: ({ currency: string } & Partial<typeof totales>)[] = []): ResumenContable {
  const principal = { ...totales, ...parcial };
  return {
    currency: 'EUR',
    totals: principal,
    byCurrency: [{ currency: 'EUR', ...principal }, ...otras.map((o) => ({ ...totales, ...o }))],
    series: [],
    byClient: [],
  };
}

function perfil(parcial: Partial<BillingProfileResponse['profile']> = {}): BillingProfileResponse {
  return {
    profile: {
      companyName: 'Empresa Ejemplo, S. L.',
      taxId: 'B12345678',
      address: '',
      email: '',
      phone: '',
      currency: 'EUR',
      vatRate: 21,
      invoicePrefix: 'FRA',
      paymentTermsDays: 30,
      defaultIrpfRate: 0,
      sifMode: 'no_verifactu',
      iban: 'ES91 2100 0418 4502 0005 1332',
      bic: '',
      bankName: '',
      footer: '',
      ...parcial,
    },
    stripe: { hasSecretKey: false, hasWebhookSecret: false, publishableKey: '' },
    smtp: { configured: true, host: 'smtp.ejemplo.test', port: 587, secure: false, user: '', from: 'facturas@ejemplo.test', fromName: '', hasPassword: false },
    invoiceSeq: 0,
  };
}

function correo(parcial: Partial<CorreoAjustes> = {}): CorreoAjustes {
  return {
    transport: 'smtp',
    fallbackSmtp: true,
    smtpConfigured: true,
    ready: true,
    mailway: { configured: false, connected: false, clientId: null, clientName: null, senderEmail: null, keyPrefix: null },
    ...parcial,
  };
}

const dinero = (c: number) => `${(c / 100).toFixed(2)} €`;

describe('pestañas y anclas de la URL', () => {
  it('manda ?tab= y, sin él, «Resumen»', () => {
    expect(pestanaDe(null)).toBe('resumen');
    expect(pestanaDe('cobros')).toBe('cobros');
    expect(pestanaDe('COBROS')).toBe('cobros');
    expect(pestanaDe('inventada')).toBe('resumen');
  });

  it('un ancla sin pestaña abre la que contiene la sección', () => {
    expect(pestanaDe(null, '#correo')).toBe('ajustes');
    expect(pestanaDe(null, '#banco')).toBe('ajustes');
    expect(pestanaDe(null, '#gateway')).toBe('ia');
    expect(pestanaDe(null, '#facturas')).toBe('facturas');
    // Con las dos cosas, manda la pestaña.
    expect(pestanaDe('facturas', '#correo')).toBe('facturas');
  });

  it('acepta los nombres con los que el panel cita las secciones', () => {
    expect(destinoAncla('#correo-saliente')).toEqual({ tab: 'ajustes', id: 'correo' });
    expect(destinoAncla('#smtp')).toEqual({ tab: 'ajustes', id: 'correo' });
    expect(destinoAncla('#datos-empresa')).toEqual({ tab: 'ajustes', id: 'empresa' });
    expect(destinoAncla('#iban')).toEqual({ tab: 'ajustes', id: 'banco' });
    expect(destinoAncla('#gateway-ia')).toEqual({ tab: 'ia', id: 'gateway' });
    expect(destinoAncla('#no-existe')).toBeNull();
    expect(destinoAncla('')).toBeNull();
  });

  it('construye la ruta de cada pestaña con sus filtros y su ancla', () => {
    expect(rutaContabilidad('resumen')).toBe('/accounting');
    expect(rutaContabilidad('cobros')).toBe('/accounting?tab=cobros');
    expect(rutaContabilidad('facturas', { params: { estado: 'draft', q: '' } })).toBe('/accounting?tab=facturas&estado=draft');
    expect(rutaContabilidad('ajustes', { ancla: 'banco' })).toBe('/accounting?tab=ajustes#banco');
  });
});

describe('estado y filtros de las facturas', () => {
  const lista = [
    factura({ id: 'a', number: 'FRA-2026-0001', status: 'draft', overdue: false, workspace_name: 'Alfa' }),
    factura({ id: 'b', number: 'FRA-2026-0002', status: 'issued', overdue: false, workspace_name: 'Beta Sistemas' }),
    factura({ id: 'c', number: 'FRA-2026-0003', status: 'issued', overdue: true, workspace_name: 'García y Asociados', client_tax_id: 'A87654321' }),
    factura({ id: 'd', number: 'FRA-2026-0004', status: 'paid', overdue: false, workspace_name: null, client_name: 'Cuenta eliminada' }),
    factura({ id: 'e', number: 'FRA-2026-0005', status: 'void', overdue: false }),
  ];

  it('una emitida fuera de plazo se lee como vencida; una pagada, nunca', () => {
    expect(estadoFactura({ status: 'issued', overdue: true })).toBe('overdue');
    expect(estadoFactura({ status: 'issued', overdue: false })).toBe('issued');
    expect(estadoFactura({ status: 'paid', overdue: true })).toBe('paid');
  });

  it('«Emitidas» incluye las vencidas y «Vencidas» solo las que lo están', () => {
    expect(filtrarFacturas(lista, { estado: 'issued' }).map((f) => f.id)).toEqual(['b', 'c']);
    expect(filtrarFacturas(lista, { estado: 'overdue' }).map((f) => f.id)).toEqual(['c']);
    expect(filtrarFacturas(lista, { estado: 'draft' }).map((f) => f.id)).toEqual(['a']);
    expect(filtrarFacturas(lista, {}).length).toBe(5);
  });

  it('busca por número, cliente y NIF, sin distinguir tildes ni mayúsculas', () => {
    expect(filtrarFacturas(lista, { texto: 'garcia' }).map((f) => f.id)).toEqual(['c']);
    expect(filtrarFacturas(lista, { texto: '0002' }).map((f) => f.id)).toEqual(['b']);
    expect(filtrarFacturas(lista, { texto: 'a8765' }).map((f) => f.id)).toEqual(['c']);
    // Sin cuenta viva se busca por el nombre congelado al emitir.
    expect(filtrarFacturas(lista, { texto: 'eliminada' }).map((f) => f.id)).toEqual(['d']);
    expect(filtrarFacturas(lista, { texto: 'beta', estado: 'paid' })).toEqual([]);
  });

  it('cuenta cuántas hay en cada filtro', () => {
    expect(contarPorEstado(lista)).toEqual({ '': 5, draft: 1, issued: 2, overdue: 1, paid: 1, void: 1 });
  });

  it('el filtro de la URL solo admite estados conocidos', () => {
    expect(filtroDe('draft')).toBe('draft');
    expect(filtroDe('overdue')).toBe('overdue');
    expect(filtroDe('cualquiera')).toBe('');
    expect(filtroDe(null)).toBe('');
  });

  it('no suma importes de monedas distintas', () => {
    expect(totalDe([factura({ total_cents: 100 }), factura({ total_cents: 250 })])).toEqual({ cents: 350, currency: 'EUR' });
    expect(totalDe([factura({ total_cents: 100 }), factura({ total_cents: 250, currency: 'USD' })])).toBeNull();
    expect(totalDe([])).toBeNull();
  });
});

describe('cobros', () => {
  it('ordena lo pendiente por vencimiento y deja fuera lo que no está emitido', () => {
    const orden = ordenarCobros([
      factura({ id: 'tarde', effective_due_at: AHORA + 20 * DIA }),
      factura({ id: 'pagada', status: 'paid', effective_due_at: AHORA - 40 * DIA }),
      factura({ id: 'vencida', effective_due_at: AHORA - 10 * DIA, overdue: true }),
      factura({ id: 'sin-fecha', effective_due_at: null }),
      factura({ id: 'pronto', effective_due_at: AHORA + 2 * DIA }),
      factura({ id: 'borrador', status: 'draft', effective_due_at: null }),
    ]);
    expect(orden.map((f) => f.id)).toEqual(['vencida', 'pronto', 'tarde', 'sin-fecha']);
  });

  it('cuenta días de calendario, no bloques de 24 horas', () => {
    const noche = new Date(2026, 11, 18, 23, 30).getTime();
    const manana = new Date(2026, 11, 19, 0, 30).getTime();
    expect(diasDeCalendario(manana, noche)).toBe(1);
    expect(diasDeCalendario(noche, noche)).toBe(0);
    expect(diasDeCalendario(new Date(2026, 11, 11, 9, 0).getTime(), noche)).toBe(-7);
  });

  it('dice el vencimiento con palabras', () => {
    expect(textoVencimiento({ effective_due_at: AHORA + 5 * DIA, overdue: false }, AHORA)).toBe('Vence en 5 días');
    expect(textoVencimiento({ effective_due_at: AHORA + DIA, overdue: false }, AHORA)).toBe('Vence mañana');
    expect(textoVencimiento({ effective_due_at: AHORA + 3600_000, overdue: false }, AHORA)).toBe('Vence hoy');
    expect(textoVencimiento({ effective_due_at: AHORA - 3600_000, overdue: true }, AHORA)).toBe('Venció hoy');
    expect(textoVencimiento({ effective_due_at: AHORA - DIA, overdue: true }, AHORA)).toBe('Venció ayer');
    expect(textoVencimiento({ effective_due_at: AHORA - 12 * DIA, overdue: true }, AHORA)).toBe('Venció hace 12 días');
    expect(textoVencimiento({ effective_due_at: null, overdue: false }, AHORA)).toBe('Sin vencimiento');
  });
});

describe('«Para hacer»', () => {
  it('sin nada pendiente y con todo configurado, queda vacía', () => {
    expect(paraHacer({ resumen: resumen({}), perfil: perfil(), correo: correo(), dinero })).toEqual([]);
  });

  it('lo vencido va primero y lleva a «Cobros»; los borradores, a su filtro', () => {
    const tareas = paraHacer({
      resumen: resumen({ overdueCount: 2, overdue: 60000, draftCount: 1, draft: 12100 }),
      perfil: perfil(),
      correo: correo(),
      dinero,
    });
    expect(tareas.map((t) => t.key)).toEqual(['vencidas', 'borradores']);
    expect(tareas[0]).toMatchObject({ tone: 'err', titulo: '2 facturas vencidas sin cobrar', to: '/accounting?tab=cobros' });
    expect(tareas[0].detalle).toContain('600.00 €');
    expect(tareas[1]).toMatchObject({ tone: 'info', titulo: '1 borrador por emitir', to: '/accounting?tab=facturas&estado=draft' });
  });

  it('cuenta también las facturas en otras monedas, sin sumar sus importes', () => {
    const tareas = paraHacer({
      resumen: resumen({ draftCount: 1, draft: 5000 }, [{ currency: 'USD', draftCount: 2, draft: 99900 }]),
      perfil: perfil(),
      correo: correo(),
      dinero,
    });
    expect(tareas[0].titulo).toBe('3 borradores por emitir');
    expect(tareas[0].detalle).toContain('50.00 €');
    expect(tareas[0].detalle).not.toContain('999');
  });

  it('avisa de lo que impide facturar, cobrar o enviar, con el enlace a su sección', () => {
    const tareas = paraHacer({
      resumen: resumen({}),
      perfil: perfil({ taxId: ' ', iban: '' }),
      correo: correo({ ready: false, smtpConfigured: false }),
      dinero,
    });
    expect(tareas.map((t) => [t.key, t.to])).toEqual([
      ['fiscal', '/accounting?tab=ajustes#empresa'],
      ['iban', '/accounting?tab=ajustes#banco'],
      ['correo', '/accounting?tab=ajustes#correo'],
    ]);
    expect(tareas.every((t) => t.tone === 'warn')).toBe(true);
  });

  it('con Mailway elegido, el correo se arregla en los ajustes del panel', () => {
    const tareas = paraHacer({ resumen: resumen({}), perfil: perfil(), correo: correo({ transport: 'mailway', ready: false }), dinero });
    expect(tareas).toHaveLength(1);
    expect(tareas[0].to).toBe('/settings#correo');
  });

  it('mientras los datos no han llegado no inventa tareas', () => {
    expect(paraHacer({ dinero })).toEqual([]);
  });
});

describe('ajustes', () => {
  it('valida el dígito de control del IBAN', () => {
    expect(ibanValido('ES91 2100 0418 4502 0005 1332')).toBe(true);
    expect(ibanValido('es9121000418450200051332')).toBe(true);
    expect(ibanValido('DE89 3704 0044 0532 0130 00')).toBe(true);
    // Una cifra cambiada.
    expect(ibanValido('ES91 2100 0418 4502 0005 1333')).toBe(false);
    // Un IBAN español tiene 24 caracteres.
    expect(ibanValido('ES91 2100 0418 4502 0005 133')).toBe(false);
    expect(ibanValido('2100 0418 4502 0005 1332')).toBe(false);
    expect(ibanValido('')).toBe(false);
  });

  it('agrupa el IBAN de cuatro en cuatro', () => {
    expect(formatearIban('es9121000418450200051332')).toBe('ES91 2100 0418 4502 0005 1332');
    expect(formatearIban(' ES91 21000418 4502 0005 1332 ')).toBe('ES91 2100 0418 4502 0005 1332');
  });

  it('pone cada paso del impago en su día, contando desde la emisión', () => {
    const hitos = hitosImpago(30, 7, 30);
    expect(hitos.map((h) => h.dia)).toEqual([0, 30, 37, 60]);
    expect(hitos.map((h) => h.tone)).toEqual(['neutral', 'warn', 'warn', 'err']);
  });
});

describe('importes que se pueden dar por cobrados', () => {
  it('sin rectificar, solo el total', () => {
    expect(importesDeCobro(factura({ pending_cents: 12100 }))).toEqual([12100]);
    expect(importesDeCobro(factura({}))).toEqual([12100]);
  });
  it('rectificada: primero lo pendiente, y el total por si pagó antes', () => {
    expect(importesDeCobro(factura({ pending_cents: 6050 }))).toEqual([6050, 12100]);
    expect(importesDeCobro(factura({ pending_cents: 15000 }))).toEqual([15000, 12100]);
  });
  it('sin nada pendiente, solo cabe el total', () => {
    expect(importesDeCobro(factura({ pending_cents: 0 }))).toEqual([12100]);
  });
  it('un abono se marca por su importe', () => {
    expect(importesDeCobro(factura({ invoice_type: 'rectificativa', total_cents: -6050, pending_cents: 0 }))).toEqual([-6050]);
  });
});
