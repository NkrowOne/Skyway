/**
 * Plazos de conservación (RGPD 3): una sola tabla, 12 meses por el calendario
 * para la actividad, el correo enviado y la captación sin respuesta; el asunto
 * del correo se vacía a los 30 días; las aceptaciones del contrato duran 5 años
 * desde el fin; las facturas nunca se borran solas, solo se avisa.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, createProduct, createProject, createSubscription, createUser, createWorkspaceRow, getSetting, initDb, insertAlert, negocioAll, negocioGet, negocioRun } from '../src/db';
import { finDeContrato, registrarFinContrato } from '../src/legal';
import { PLAZOS, haceMeses, plazosTick, purgarPlazos } from '../src/plazos';
import { hashPassword } from '../src/util';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const DIA = 86_400_000;
let app: FastifyInstance;
let adminCookie = '';

beforeAll(async () => {
  initDb();
  createUser('admin@plazos.test', hashPassword('secreto123'), 'admin');
  app = buildApp();
  await app.ready();
  const r = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { ...SAME_ORIGIN, 'content-type': 'application/json' },
    payload: JSON.stringify({ email: 'admin@plazos.test', password: 'secreto123' }),
  });
  const set = r.headers['set-cookie'];
  adminCookie = (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
});

afterAll(async () => {
  await app.close();
  closeDb();
});

function aceptacion(id: string, workspaceId: string, at: number, version = '1'): void {
  negocioRun(
    `INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via) VALUES (?, ?, 'encargo', ?, 'https://nubimio.test/contrato', ?, 'client_link')`,
    id,
    workspaceId,
    version,
    at,
  );
}

const idsDe = (sql: string) => negocioAll<{ id: string }>(sql).map((f) => f.id).sort();

describe('tabla de plazos', () => {
  it('cada plazo apunta a una tabla y una columna que existen', () => {
    for (const p of PLAZOS) {
      const cols = negocioAll<{ name: string }>(`PRAGMA table_info(${p.tabla})`).map((c) => c.name);
      expect(cols, `${p.tabla}.${p.columna}`).toContain(p.columna);
    }
    expect(Object.fromEntries(PLAZOS.map((p) => [p.id, p.meses]))).toEqual({
      actividad: 12,
      correo_enviado: 12,
      captacion: 12,
      encargos: 12,
      minutos: 24,
      respuestas: 12,
      lista_robinson: 37,
      lista_robinson_sin_envio: 1,
      aceptaciones: 60,
      declaraciones: 60,
      documentos: 60,
      facturas: 72,
      visitas: 25,
      visitas_detalle: 13,
      justificantes: 72,
      gastos: 72,
      asistente: 73,
    });
  });

  it('haceMeses cuenta por meses del calendario y ajusta el último día', () => {
    expect(new Date(haceMeses(Date.UTC(2027, 2, 31, 10), 12)).toISOString()).toBe('2026-03-31T10:00:00.000Z');
    expect(new Date(haceMeses(Date.UTC(2028, 1, 29), 12)).toISOString()).toBe('2027-02-28T00:00:00.000Z');
  });
});

describe('purga', () => {
  const ahora = Date.UTC(2030, 5, 15, 12);

  it('actividad, correo y captación: borra lo de más de 12 meses y conserva lo demás', () => {
    const viejo = Date.UTC(2029, 5, 15, 11);
    const justo = Date.UTC(2029, 5, 15, 13);
    const audit = { run: (...a: unknown[]) => negocioRun("INSERT INTO audit_log (id, ts, actor, action) VALUES (?, ?, 'prueba', 'prueba')", ...a) };
    audit.run('au_viejo', viejo);
    audit.run('au_justo', justo);
    const mail = { run: (...a: unknown[]) => negocioRun("INSERT INTO mail_log (id, ts, kind, to_addr, subject, transport, status) VALUES (?, ?, 'test', 'a@b.test', 'Asunto', 'smtp', 'sent')", ...a) };
    mail.run('ml_viejo', viejo);
    mail.run('ml_justo', justo);
    const op = { run: (...a: unknown[]) => negocioRun("INSERT INTO captacion_oportunidades (id, slug, nombre, estado, datos, created_at, updated_at) VALUES (?, ?, 'Negocio', ?, '{}', ?, ?)", ...a) };
    op.run('op_vieja', 'op-vieja', 'presentada', viejo, viejo);
    op.run('op_rechazada', 'op-rechazada', 'rechazada', viejo, viejo);
    op.run('op_aceptada', 'op-aceptada', 'aceptada', viejo, viejo);
    op.run('op_reciente', 'op-reciente', 'presentada', viejo, justo);
    negocioRun("INSERT INTO captacion_bajas (id, tipo, huella, created_at) VALUES ('baja_vieja', 'correo', 'h', ?)", viejo);

    purgarPlazos(ahora);

    expect(idsDe("SELECT id FROM audit_log WHERE id LIKE 'au_%'")).toEqual(['au_justo']);
    expect(idsDe("SELECT id FROM mail_log WHERE id LIKE 'ml_%'")).toEqual(['ml_justo']);
    expect(idsDe('SELECT id FROM captacion_oportunidades')).toEqual(['op_aceptada', 'op_reciente']);
    // La lista de no contactar nunca se borra.
    expect(idsDe('SELECT id FROM captacion_bajas')).toEqual(['baja_vieja']);
  });

  it('el asunto del correo se vacía a los 30 días y la fila sigue', () => {
    const mail = { run: (...a: unknown[]) => negocioRun("INSERT INTO mail_log (id, ts, kind, to_addr, subject, transport, status) VALUES (?, ?, 'test', 'a@b.test', 'Factura 12', 'smtp', 'sent')", ...a) };
    mail.run('asu_viejo', ahora - 31 * DIA);
    mail.run('asu_reciente', ahora - 29 * DIA);
    const r = purgarPlazos(ahora);
    expect(r.asunto_correo).toBeGreaterThanOrEqual(1);
    expect(negocioAll("SELECT id, subject, to_addr FROM mail_log WHERE id LIKE 'asu_%' ORDER BY id")).toEqual([
      { id: 'asu_reciente', subject: 'Factura 12', to_addr: 'a@b.test' },
      { id: 'asu_viejo', subject: '', to_addr: 'a@b.test' },
    ]);
  });

  it('con una incidencia crítica abierta no se borra la actividad de esas fechas', () => {
    const viejo = Date.UTC(2029, 0, 1);
    negocioRun("INSERT INTO audit_log (id, ts, actor, action) VALUES ('au_incidencia', ?, 'prueba', 'prueba')", viejo);
    const alerta = insertAlert({ severity: 'critical', type: 'prueba', title: 'Incidencia', message: 'En curso' })!;
    negocioRun('UPDATE alerts SET ts = ? WHERE id = ?', viejo + 10 * DIA, alerta.id);
    purgarPlazos(ahora);
    expect(idsDe("SELECT id FROM audit_log WHERE id = 'au_incidencia'")).toEqual(['au_incidencia']);
    negocioRun('UPDATE alerts SET resolved_at = ? WHERE id = ?', ahora, alerta.id);
    purgarPlazos(ahora);
    expect(idsDe("SELECT id FROM audit_log WHERE id = 'au_incidencia'")).toEqual([]);
  });

  it('aceptaciones: con la cuenta viva se quedan; tras el fin, 5 años desde el fin', () => {
    const viva = createWorkspaceRow('Cuenta viva');
    aceptacion('ac_viva', viva.id, Date.UTC(2020, 0, 1));
    aceptacion('ac_fin_reciente', 'ws_fin_reciente', Date.UTC(2020, 0, 1));
    registrarFinContrato('ws_fin_reciente', Date.UTC(2026, 0, 1));
    aceptacion('ac_fin_viejo', 'ws_fin_viejo', Date.UTC(2020, 0, 1));
    registrarFinContrato('ws_fin_viejo', Date.UTC(2025, 5, 1));
    // Una cuenta borrada antes de anotar el fin: cuenta desde la última aceptación.
    aceptacion('ac_huerfana_vieja', 'ws_huerfana', Date.UTC(2024, 0, 1));
    aceptacion('ac_huerfana_otra', 'ws_huerfana_2', Date.UTC(2026, 0, 1));

    purgarPlazos(ahora);

    expect(idsDe('SELECT id FROM aceptaciones_legales')).toEqual(['ac_fin_reciente', 'ac_huerfana_otra', 'ac_viva']);
    expect(negocioGet("SELECT 1 AS n FROM contratos_fin WHERE workspace_id = 'ws_fin_viejo'")).toBeUndefined();
  });

  it('documentos: el contrato, 5 años desde el fin; un justificante de pago, 6 desde que se guardó; con reclamación abierta, ninguno', () => {
    const doc = (id: string, tipo: string, creado: number, conservar = 0) =>
      negocioRun(
        `INSERT INTO documentos (id, referencia, workspace_id, tipo, titulo, origen, estado, conservar, created_at, updated_at) VALUES (?, ?, 'ws_docs', ?, 'x', 'subido', 'archivado', ?, ?, ?)`,
        id,
        id,
        tipo,
        conservar,
        creado,
        creado,
      );
    const T = Date.UTC(2020, 5, 1);
    registrarFinContrato('ws_docs', T);
    doc('doc_contrato', 'encargo', T);
    doc('doc_pago', 'pago', T);
    doc('doc_reclamado', 'pago', T, 1);
    const quedan = () => idsDe("SELECT id FROM documentos WHERE workspace_id = 'ws_docs'");
    purgarPlazos(Date.UTC(2025, 4, 31));
    expect(quedan()).toEqual(['doc_contrato', 'doc_pago', 'doc_reclamado']);
    purgarPlazos(Date.UTC(2025, 5, 2));
    expect(quedan()).toEqual(['doc_pago', 'doc_reclamado']);
    purgarPlazos(Date.UTC(2026, 5, 2));
    expect(quedan()).toEqual(['doc_reclamado']);
  });

  it('la autorización para mostrar la web, 5 años desde que se retira o deja de usarse, no desde el fin del contrato', () => {
    const T = Date.UTC(2020, 5, 1);
    const ws = createWorkspaceRow('Con autorización');
    const permiso = (id: string, workspaceId: string, finUso: number | null) =>
      negocioRun(
        `INSERT INTO documentos (id, referencia, workspace_id, tipo, titulo, origen, estado, created_at, updated_at, firmado_at, fin_uso_at) VALUES (?, ?, ?, 'permiso_web', 'x', 'plantilla', 'firmado', ?, ?, ?, ?)`,
        id, id, workspaceId, T, T, T, finUso,
      );
    registrarFinContrato(ws.id, T);
    registrarFinContrato('ws_sin_cuenta', T);
    permiso('per_en_uso', ws.id, null);
    permiso('per_retirado', ws.id, Date.UTC(2023, 0, 1));
    permiso('per_sin_cuenta', 'ws_sin_cuenta', null);
    const quedan = () => idsDe("SELECT id FROM documentos WHERE tipo = 'permiso_web'");
    purgarPlazos(Date.UTC(2027, 11, 31));
    expect(quedan()).toEqual(['per_en_uso', 'per_retirado']);
    purgarPlazos(Date.UTC(2028, 0, 2));
    expect(quedan()).toEqual(['per_en_uso']);
  });

  it('un cliente que se va y vuelve: a los 5 años de la primera baja no se borra nada', () => {
    const ws = createWorkspaceRow('Vuelve');
    const baja = Date.UTC(2021, 0, 10);
    aceptacion('ac_vuelve_1', ws.id, Date.UTC(2020, 0, 1));
    registrarFinContrato(ws.id, baja);
    expect(finDeContrato(ws.id)).toBe(baja);
    // Aceptar un documento suelto no es volver (A-43); una cuota nueva, sí.
    aceptacion('ac_vuelve_2', ws.id, Date.UTC(2023, 0, 1), '2');
    expect(finDeContrato(ws.id)).toBe(baja);
    const cuota = createSubscription({ workspace_id: ws.id, product_id: createProduct({ name: 'Web' }).id, service_id: null, qty: 1, unit_cents: 2900, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: Date.UTC(2023, 0, 1), cancelled_at: null });
    negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', Date.UTC(2023, 0, 1), cuota.id);
    expect(finDeContrato(ws.id)).toBeNull();
    const suyas = () => idsDe(`SELECT id FROM aceptaciones_legales WHERE workspace_id = '${ws.id}'`);

    purgarPlazos(ahora);
    expect(suyas()).toEqual(['ac_vuelve_1', 'ac_vuelve_2']);
    // El fin anterior deja de contar, pero queda en la actividad.
    expect(negocioGet('SELECT 1 AS n FROM contratos_fin WHERE workspace_id = ?', ws.id)).toBeUndefined();
    expect(negocioGet<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'contrato_reanudado' AND target_id = ?", ws.id)?.detail).toContain('2021-01-10');

    // Se vuelve a ir: los 5 años de todos sus documentos cuentan desde la segunda baja.
    const segunda = Date.UTC(2026, 11, 20);
    negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled' WHERE id = ?", cuota.id);
    registrarFinContrato(ws.id, segunda);
    expect(finDeContrato(ws.id)).toBe(segunda);
    purgarPlazos(Date.UTC(2031, 11, 19));
    expect(suyas()).toHaveLength(2);
    purgarPlazos(Date.UTC(2031, 11, 21));
    expect(suyas()).toEqual([]);
  });

  it('con un servicio en marcha no vence ninguna aceptación, aunque haya un fin anotado', () => {
    const ws = createWorkspaceRow('Con servicio');
    aceptacion('ac_servicio', ws.id, Date.UTC(2019, 0, 1));
    registrarFinContrato(ws.id, Date.UTC(2020, 0, 1));
    const p = createProject('Web viva', 'web-viva');
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', ws.id, p.id);
    purgarPlazos(ahora);
    expect(idsDe('SELECT id FROM aceptaciones_legales')).toContain('ac_servicio');
  });

  it('facturas de más de 6 años: no se borran, se abre un aviso', () => {
    const ws = createWorkspaceRow('Cuenta con facturas');
    negocioRun(
      "INSERT INTO workspace_invoices (id, workspace_id, period_start, period_end, status, issued_at, created_at) VALUES ('inv_vieja', ?, 0, 0, 'issued', ?, ?)",
      ws.id,
      Date.UTC(2024, 0, 1),
      Date.UTC(2024, 0, 1),
    );
    const r = purgarPlazos(Date.UTC(2030, 1, 1));
    expect(r.facturas_antiguas).toBe(1);
    expect(negocioGet("SELECT id FROM workspace_invoices WHERE id = 'inv_vieja'")).toBeTruthy();
    expect(negocioGet("SELECT title FROM alerts WHERE dedupe_key = 'plazos:facturas_antiguas' AND resolved_at IS NULL")).toEqual({
      title: 'Facturas con más de 6 años',
    });
  });

  it('el planificador purga una vez al día como mucho', () => {
    const t = Date.UTC(2031, 0, 10);
    expect(plazosTick(t)).not.toBeNull();
    expect(plazosTick(t + 3_600_000)).toBeNull();
    expect(getSetting('plazos:ultima_purga')).toBe(String(t));
    expect(plazosTick(t + DIA)).not.toBeNull();
  });
});

describe('fin del contrato', () => {
  it('eliminar una cuenta anota el fin del contrato', async () => {
    const ws = createWorkspaceRow('Cuenta que se va');
    const r = await app.inject({ method: 'DELETE', url: `/api/workspaces/${ws.id}`, headers: { cookie: adminCookie, ...SAME_ORIGIN } });
    expect(r.statusCode, r.body).toBe(200);
    expect(negocioGet<{ fin_at: number }>('SELECT fin_at FROM contratos_fin WHERE workspace_id = ?', ws.id)?.fin_at).toBeGreaterThan(0);
  });
});
