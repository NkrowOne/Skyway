/**
 * Cuadro de mando: cada cifra sale de datos reales de la base y del estado que
 * deja el host; sin datos es 0 y, si un bloque no se puede leer, null.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { cuadroDeMando } from '../src/cuadro';
import { closeDb, createDeployment, createInvoice, createProduct, createProject, createService, createSubscription, createWorkspaceRow, guardarCaptacionOportunidad, initDb, negocioRun, setServiceStopped, updateDeployment } from '../src/db';
import { crearGasto, type DatosGasto } from '../src/gastos';

const HORA = 3_600_000;
const DIA = 24 * HORA;
// A mitad de mes y de año, para que «este mes» y «este año» no coincidan.
const AHORA = new Date(2027, 5, 15, 12).getTime();

const gasto = (fecha: string, baseCents: number): DatosGasto => ({
  fecha, proveedor: 'Proveedor', nif: '', pais: 'ES', numeroFactura: '', concepto: 'Servidor', categoria: 'otros', baseCents, tipoIva: 21, cuotaIvaCents: Math.round(baseCents * 0.21),
  clase: 'interior', deduciblePct: 100, retencionPct: 0, retencionCents: 0, retencionClase: null, workspaceId: null, periodicidad: 'unico',
});
const estadoCopias = (contenido: string): void => {
  fs.mkdirSync(path.join(config.dataDir, 'copias'), { recursive: true });
  fs.writeFileSync(path.join(config.dataDir, 'copias', 'estado.json'), contenido);
};

beforeAll(() => initDb());
afterAll(() => closeDb());

describe('cuadro de mando', () => {
  it('sin datos: ceros, nunca cifras de ejemplo', () => {
    expect(cuadroDeMando('EUR', AHORA)).toEqual({
      dinero: { cobradoAnioCents: 0, gastadoMesCents: 0, gastadoAnioCents: 0 },
      captacion: { presentadas: 0, respondieron: 0, aceptadas: 0, sinAtender: 0 },
      altas: { enCurso: 0, atencion: 0 },
      renovaciones: { dias: 60, total: 0, importeCents: 0, proxima: null },
      servicios: { activos: 0, caidos: 0, sinPublicar: 0, servidoresCaidos: 0 },
      copias: { estado: 'sin_configurar', ultimaAt: null },
    });
  });

  it('dinero: solo lo cobrado y gastado este año, en la moneda del perfil', async () => {
    const ws = createWorkspaceRow('Cobros');
    const base = { workspace_id: ws.id, period_start: 0, period_end: 1, currency: 'EUR', subtotal_cents: 0, tax_cents: 0, tax_rate: 0, lines: '[]' };
    createInvoice({ ...base, status: 'paid', number: 'F-1', total_cents: 10_000, issued_at: AHORA, paid_at: new Date(2027, 1, 3).getTime() });
    createInvoice({ ...base, status: 'paid', number: 'F-2', total_cents: 7000, issued_at: AHORA, paid_at: new Date(2026, 11, 31).getTime() });
    createInvoice({ ...base, status: 'issued', number: 'F-3', total_cents: 50_000, issued_at: AHORA, due_at: AHORA + DIA });
    createInvoice({ ...base, currency: 'USD', status: 'paid', number: 'F-4', total_cents: 900, issued_at: AHORA, paid_at: AHORA });
    await crearGasto(gasto('2027-06-02', 1000), null, 'prueba', AHORA);
    // Con retención: lo retenido se ingresa en Hacienda, así que también es gasto.
    await crearGasto({ ...gasto('2027-03-02', 2000), retencionPct: 15, retencionCents: 300, retencionClase: 'profesional' }, null, 'prueba', AHORA);
    expect(cuadroDeMando('EUR', AHORA).dinero).toEqual({ cobradoAnioCents: 10_000, gastadoMesCents: 1210, gastadoAnioCents: 3630 });
  });

  it('captación y altas: por dónde han pasado y lo que está parado', () => {
    guardarCaptacionOportunidad({ slug: 'bar-uno', id_fuente: null, nombre: 'Bar Uno', estado: 'presentada', datos: '{}' });
    guardarCaptacionOportunidad({ slug: 'bar-dos', id_fuente: null, nombre: 'Bar Dos', estado: 'detectada', datos: '{}' });
    const respuesta = (id: string, atendida: number | null) =>
      negocioRun("INSERT INTO captacion_respuestas (id, uso, jmap_id, slug, tipo, recibida_at, atendida_at, created_at) VALUES (?, 'captacion', ?, 'bar-uno', 'respuesta', ?, ?, ?)", id, id, AHORA, atendida, AHORA);
    respuesta('r1', null);
    respuesta('r2', AHORA);
    // Lo automático no espera a nadie; lo de datos personales, sí.
    const otra = (id: string, tipo: string, categoria: string | null, motivo: string | null) =>
      negocioRun("INSERT INTO captacion_respuestas (id, uso, jmap_id, tipo, categoria, ia_motivo, recibida_at, created_at) VALUES (?, 'soporte', ?, ?, ?, ?, ?, ?)", id, id, tipo, categoria, motivo, AHORA, AHORA);
    otra('r3', 'soporte', 'automatico', null);
    otra('r4', 'automatica', null, null);
    otra('r5', 'soporte', 'automatico', 'datos');
    const ws = createWorkspaceRow('Altas');
    for (const [i, estado] of ['esperando_dns', 'atencion', 'hecho', 'cancelada'].entries()) {
      negocioRun('INSERT INTO altas_web (id, workspace_id, quote_id, negocio, estado, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', `a${i}`, ws.id, `q${i}`, 'Negocio', estado, `h${i}`, AHORA, AHORA);
    }
    const c = cuadroDeMando('EUR', AHORA);
    expect(c.captacion).toEqual({ presentadas: 1, respondieron: 0, aceptadas: 0, sinAtender: 2 });
    expect(c.altas).toEqual({ enCurso: 2, atencion: 1 });
  });

  it('renovaciones: las de los próximos 60 días, con su importe y la primera', () => {
    const p = createProduct({ name: 'Renovación', price_cents: 3900, billing_model: 'subscription', interval: 'yearly', tax_rate: 21 } as Parameters<typeof createProduct>[0]);
    const cuota = (nombre: string, inicio: Date) => {
      const ws = createWorkspaceRow(nombre);
      createSubscription({ workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'yearly', status: 'active', started_at: inicio.getTime(), cancelled_at: null, anchor_day: 1 } as Parameters<typeof createSubscription>[0]);
      return ws;
    };
    const cerca = cuota('Cerca', new Date(2026, 6, 1));
    cuota('Lejos', new Date(2026, 10, 1));
    const r = cuadroDeMando('EUR', AHORA).renovaciones!;
    expect(r).toMatchObject({ dias: 60, total: 1, importeCents: 4719, proxima: { workspaceId: cerca.id, nombre: 'Cerca' } });
    expect(new Date(r.proxima!.venceMs).getMonth()).toBe(6);
  });

  it('servicios: caído es el que tiene su alerta abierta; uno parado a propósito no cuenta', () => {
    const proyecto = createProject('Webs', 'webs');
    const [bien, mal, parado, nunca] = ['bien', 'mal', 'parado', 'nunca'].map((n) => createService(proyecto.id, n, n, 'image', { image: 'nginx' } as Parameters<typeof createService>[4]));
    const publicar = (servicio: string, status: 'success' | 'failed') => updateDeployment(createDeployment(servicio, 'manual').id, { status });
    for (const s of [bien, mal, parado]) publicar(s.id, 'success');
    // Uno que solo ha fallado no está en funcionamiento; un fallo posterior no quita el que ya corría.
    publicar(nunca.id, 'failed');
    publicar(bien.id, 'failed');
    const alerta = (id: string, servicio: string, tipo: string, resuelta: number | null) =>
      negocioRun("INSERT INTO alerts (id, ts, severity, type, service_id, title, message, resolved_at) VALUES (?, ?, 'critical', ?, ?, 't', 'm', ?)", id, AHORA, tipo, servicio, resuelta);
    alerta('al1', mal.id, 'service_down', null);
    alerta('al2', mal.id, 'crash_loop', null);
    alerta('al3', bien.id, 'service_down', AHORA);
    alerta('al4', parado.id, 'service_down', null);
    setServiceStopped(parado.id, true);
    expect(cuadroDeMando('EUR', AHORA).servicios).toEqual({ activos: 2, caidos: 1, sinPublicar: 1, servidoresCaidos: 0 });
  });

  it('copias: al día, atrasada, fallida o ilegible', () => {
    const con = (fin: number, resultado: string) => estadoCopias(JSON.stringify({ formato: 1, configuradas: true, ultima: { resultado }, ultimaCorrecta: { fin: new Date(fin).toISOString() } }));
    con(AHORA - 5 * HORA, 'correcta');
    expect(cuadroDeMando('EUR', AHORA).copias).toEqual({ estado: 'al_dia', ultimaAt: AHORA - 5 * HORA });
    con(AHORA - 40 * HORA, 'correcta');
    expect(cuadroDeMando('EUR', AHORA).copias!.estado).toBe('atrasada');
    con(AHORA - 5 * HORA, 'fallida');
    expect(cuadroDeMando('EUR', AHORA).copias!.estado).toBe('fallida');
    estadoCopias('{roto');
    expect(cuadroDeMando('EUR', AHORA).copias).toEqual({ estado: 'sin_datos', ultimaAt: null });
  });

  it('un bloque que falla vale null y no se lleva a los demás', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    negocioRun('ALTER TABLE altas_web RENAME TO altas_web_fuera');
    try {
      const c = cuadroDeMando('EUR', AHORA);
      expect(c.altas).toBeNull();
      expect(c.dinero).not.toBeNull();
      expect(error).toHaveBeenCalled();
    } finally {
      negocioRun('ALTER TABLE altas_web_fuera RENAME TO altas_web');
      error.mockRestore();
    }
  });
});
