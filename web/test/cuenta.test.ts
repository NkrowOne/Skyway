import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api';
import {
  actorLegible,
  agruparPorDia,
  claveDia,
  destinoActividad,
  detalleMailway,
  enElLimite,
  errorParteLocal,
  etiquetaAccionMailway,
  importeCuota,
  leerDestinos,
  mensajeErrorCorreo,
  ocupacionBuzon,
  rotuloDia,
  serieDiaria,
  servidoresDeCuenta,
  unirPaginas,
  usoCorreo,
  usoDe,
} from '../src/cuenta';

const err = (status: number, code: string, message = 'mensaje del servidor') => new ApiError(status, message, code);

describe('mensajeErrorCorreo', () => {
  it('traduce cada código a un texto claro', () => {
    expect(mensajeErrorCorreo(err(409, 'mail_limit'), 'buzon')).toContain('todos los buzones contratados');
    expect(mensajeErrorCorreo(err(409, 'mail_limit'), 'alias')).toContain('más alias');
    expect(mensajeErrorCorreo(err(403, 'self_service_disabled'))).toContain('ha desactivado la gestión del correo');
    expect(mensajeErrorCorreo(err(409, 'mail_in_use'))).toContain('remitente de una clave de envío');
    expect(mensajeErrorCorreo(err(502, 'mail_unavailable'))).toContain('No se ha podido conectar');
    expect(mensajeErrorCorreo(err(503, 'mail_maintenance'))).toContain('mantenimiento');
    expect(mensajeErrorCorreo(err(400, 'confirm_mismatch'))).toBe('La dirección escrita no coincide con la del buzón.');
  });

  it('usa el mensaje del servidor en las validaciones y en el dominio que no está listo', () => {
    expect(mensajeErrorCorreo(err(400, 'validation', 'Cada destino debe ser una dirección de correo válida.'))).toBe('Cada destino debe ser una dirección de correo válida.');
    expect(mensajeErrorCorreo(err(409, 'mail_domain_not_ready', 'Falta comprobar que el dominio es tuyo.'))).toBe('Falta comprobar que el dominio es tuyo.');
  });

  it('cae en el mensaje del error para lo desconocido', () => {
    expect(mensajeErrorCorreo(err(500, 'internal', 'Error interno'))).toBe('Error interno');
    expect(mensajeErrorCorreo(new Error('red caída'))).toBe('red caída');
  });
});

describe('errorParteLocal', () => {
  it('acepta lo que acepta el servidor', () => {
    expect(errorParteLocal('ana')).toBeNull();
    expect(errorParteLocal('Ana.Garcia')).toBeNull();
    expect(errorParteLocal('info-2026_x')).toBeNull();
  });
  it('rechaza vacíos, caracteres raros, extremos y dobles puntos', () => {
    expect(errorParteLocal('  ')).toBe('Indica la parte anterior a la @.');
    expect(errorParteLocal('ana@x')).not.toBeNull();
    expect(errorParteLocal('.ana')).not.toBeNull();
    expect(errorParteLocal('ana.')).not.toBeNull();
    expect(errorParteLocal('a..b')).toBe('El nombre no puede contener dos puntos seguidos.');
    expect(errorParteLocal('a'.repeat(65))).toBe('El nombre no puede superar los 64 caracteres.');
  });
});

describe('leerDestinos', () => {
  it('separa por líneas, comas y espacios, en minúsculas y sin repetir', () => {
    expect(leerDestinos('Ana@Empresa.com\nluis@empresa.com, ana@empresa.com')).toEqual({ validos: ['ana@empresa.com', 'luis@empresa.com'], invalidos: [] });
  });
  it('señala lo que no es una dirección', () => {
    expect(leerDestinos('ana@empresa.com nada')).toEqual({ validos: ['ana@empresa.com'], invalidos: ['nada'] });
    expect(leerDestinos('')).toEqual({ validos: [], invalidos: [] });
  });
});

describe('ocupación y límites', () => {
  it('calcula el porcentaje del buzón y su tono', () => {
    expect(ocupacionBuzon(null, 1024)).toEqual({ pct: null, tono: 'neutral' });
    expect(ocupacionBuzon(512 * 1024 * 1024, 1024)).toEqual({ pct: 50, tono: 'neutral' });
    expect(ocupacionBuzon(950 * 1024 * 1024, 1000).tono).toBe('warn');
    expect(ocupacionBuzon(2000 * 1024 * 1024, 1000)).toEqual({ pct: 100, tono: 'err' });
  });
  it('un máximo de 0 no limita, salvo en el correo: allí es que no puede crear ninguno', () => {
    expect(usoDe(3, 5)).toBe('3 de 5');
    expect(usoDe(3, 0)).toBe('3');
    expect(usoCorreo(0, 0)).toBe('0 de 0');
    expect(enElLimite(4, 5)).toBe(false);
    expect(enElLimite(5, 5)).toBe(true);
    expect(enElLimite(0, 0)).toBe(true);
  });
  it('importe de una cuota', () => {
    expect(importeCuota({ qty: 1.5, unitCents: 1001 })).toBe(1502);
  });
});

describe('actividad', () => {
  const ahora = new Date(2026, 11, 18, 12, 0).getTime();
  const hoy = new Date(2026, 11, 18, 9, 30).getTime();
  const ayer = new Date(2026, 11, 17, 23, 59).getTime();
  const antes = new Date(2026, 11, 14, 8, 0).getTime();
  const anioPasado = new Date(2025, 2, 3, 8, 0).getTime();

  it('pone rótulo a cada día', () => {
    expect(rotuloDia(hoy, ahora)).toBe('Hoy');
    expect(rotuloDia(ayer, ahora)).toBe('Ayer');
    expect(rotuloDia(antes, ahora)).toMatch(/^Lunes, 14 de diciembre$/);
    expect(rotuloDia(anioPasado, ahora)).toContain('2025');
  });

  it('agrupa por día respetando el orden', () => {
    const grupos = agruparPorDia([{ ts: hoy }, { ts: hoy - 1000 }, { ts: ayer }, { ts: antes }], ahora);
    expect(grupos.map((g) => [g.rotulo, g.items.length])).toEqual([
      ['Hoy', 2],
      ['Ayer', 1],
      [grupos[2].rotulo, 1],
    ]);
    expect(grupos[2].clave).toBe(claveDia(antes));
  });

  it('une páginas sin repetir', () => {
    const it1 = { id: 'a', ts: 2, category: 'quote' as const, title: '', detail: '', actor: '', internal: false };
    const it2 = { ...it1, id: 'b', ts: 1 };
    expect(unirPaginas([{ items: [it1, it2], nextBefore: '1.b' }, { items: [it2], nextBefore: null }]).map((i) => i.id)).toEqual(['a', 'b']);
  });

  it('enlaza a las rutas reales del panel, sin rutas de administración para el propietario', () => {
    expect(destinoActividad({ type: 'quote', id: 'q 1' }, true)).toEqual({ kind: 'ruta', to: '/quotes/q%201', label: 'Ver presupuesto' });
    expect(destinoActividad({ type: 'quote', id: 'q1' }, false)).toBeNull();
    expect(destinoActividad({ type: 'request', id: 'r1' }, true)).toEqual({ kind: 'ruta', to: '/requests?id=r1', label: 'Ver solicitud' });
    expect(destinoActividad({ type: 'request', id: 'r1' }, false)).toBeNull();
    expect(destinoActividad({ type: 'project', id: 'p1' }, false)).toEqual({ kind: 'ruta', to: '/projects/p1', label: 'Ver proyecto' });
    expect(destinoActividad({ type: 'invoice', id: 'i1' }, false)).toEqual({ kind: 'pestana', tab: 'facturacion', label: 'Ver facturas' });
    expect(destinoActividad(undefined, true)).toBeNull();
  });

  it('rotula las acciones de Mailway y deja las desconocidas', () => {
    expect(etiquetaAccionMailway({ action: 'mailbox.created', label: null })).toBe('Buzón creado');
    expect(etiquetaAccionMailway({ action: 'cosa.rara', label: null })).toBe('cosa.rara');
    // El nombre que envía Mailway gana siempre a la tabla de reserva.
    expect(etiquetaAccionMailway({ action: 'mailbox.created', label: 'Alta de buzón' })).toBe('Alta de buzón');
  });
});

describe('serieDiaria', () => {
  const from = new Date(2026, 11, 1).getTime();
  const to = new Date(2026, 11, 5).getTime();
  it('rellena con 0 los días sin consumo dentro del rango', () => {
    const s = serieDiaria(
      [
        { day: '2026-12-02', requests: 3, saleCents: 120 },
        { day: '2026-12-04', requests: 1, saleCents: 30 },
      ],
      from,
      to,
      (d) => d.saleCents,
    );
    expect(s.map((p) => p.value)).toEqual([0, 120, 0, 30]);
    expect(s[0].t).toBe(from);
  });
  it('con un rango enorme, solo los días con datos y en orden', () => {
    const s = serieDiaria(
      [
        { day: '2026-12-04', requests: 1, saleCents: 30 },
        { day: '2026-01-02', requests: 3, saleCents: 120 },
      ],
      0,
      to,
      (d) => d.requests,
    );
    expect(s.map((p) => p.value)).toEqual([3, 1]);
  });
});

describe('servidoresDeCuenta', () => {
  it('deja solo los de Skyway, con el local primero', () => {
    const r = servidoresDeCuenta([
      { id: 'b', name: 'Beta', kind: 'skyway', isLocal: false, status: 'ok' },
      { id: 'm', name: 'Correo', kind: 'mailway', isLocal: false, status: 'ok' },
      { id: 'srv_local', name: 'Local', kind: 'skyway', isLocal: true, status: 'ok' },
    ]);
    expect(r.map((s) => s.id)).toEqual(['srv_local', 'b']);
  });
});

describe('detalleMailway', () => {
  it('quita los identificadores y traduce las claves', () => {
    expect(detalleMailway('id: mbx_1 · email: ana@bufete.test · status: suspended · via: token:Skyway')).toBe('ana@bufete.test · estado: suspendido');
    expect(detalleMailway('mailboxId: mbx_1 · email: a@b.es · linkId: stl_1 · hasPassword: false · ttlHours: 72')).toBe('a@b.es');
    expect(detalleMailway('')).toBe('');
    expect(detalleMailway('texto libre')).toBe('texto libre');
  });
});

describe('actorLegible', () => {
  it('quita el prefijo del origen', () => {
    expect(actorLegible('admin:ana@empresa.com')).toBe('ana@empresa.com');
    expect(actorLegible('Tú')).toBe('Tú');
    expect(actorLegible('admin')).toBe('admin');
  });
});
