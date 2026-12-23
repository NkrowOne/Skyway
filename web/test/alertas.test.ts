import { describe, expect, it } from 'vitest';
import { agruparAlertas, asuntosDe } from '../src/alertas';
import type { Alert } from '../src/types';

const alerta = (id: string, datos: Partial<Alert> = {}): Alert => ({
  id,
  ts: 1000,
  severity: 'warning',
  type: 'ws_invoice_overdue',
  nombre: 'Factura vencida',
  project_id: null,
  service_id: null,
  title: `Factura vencida: ${id}`,
  message: `Falta el cobro de ${id}.`,
  explanation: 'El aviso por correo está desactivado.',
  resolved_at: null,
  read_at: null,
  ...datos,
});

describe('asuntosDe', () => {
  it('deja lo que distingue a cada una', () => {
    expect(asuntosDe(['Factura vencida: Bar La Plaza', 'Factura vencida: Bar Norte'])).toEqual(['Bar La Plaza', 'Bar Norte']);
    expect(asuntosDe(['Activación en espera: un servicio · Óptica', 'Activación en espera: un servicio · Bar'])).toEqual(['Óptica', 'Bar']);
    expect(asuntosDe(['Activación en espera: un servicio · Óptica', 'Activación en espera: 2 servicios · Bar'])).toEqual(['un servicio · Óptica', '2 servicios · Bar']);
  });

  it('sin un separador común, los títulos enteros', () => {
    expect(asuntosDe(['3 correos sin entregar', '2 correos sin entregar'])).toEqual(['3 correos sin entregar', '2 correos sin entregar']);
    expect(asuntosDe(['Copia externa fallida', 'Copia externa fallida'])).toEqual(['Copia externa fallida', 'Copia externa fallida']);
  });

  it('dos alertas del mismo cliente conservan su nombre', () => {
    expect(asuntosDe(['Factura vencida: Bar', 'Factura vencida: Bar'])).toEqual(['Bar', 'Bar']);
  });
});

describe('agruparAlertas', () => {
  it('junta las del mismo tipo y dice el consejo una vez', () => {
    const [g, ...resto] = agruparAlertas([alerta('Bar', { ts: 1 }), alerta('Hotel', { ts: 2 })]);
    expect(resto).toEqual([]);
    expect(g.asuntos).toEqual(['Hotel', 'Bar']);
    expect(g.consejo).toBe('El aviso por correo está desactivado.');
    expect(g.mensaje).toBeNull();
  });

  it('un consejo distinto no se atribuye a todas', () => {
    expect(agruparAlertas([alerta('a'), alerta('b', { explanation: null })])[0].consejo).toBeNull();
  });

  it('lo más grave primero y, a igual gravedad, lo más reciente', () => {
    const lista = [
      alerta('vieja', { type: 'cpu_high', ts: 1 }),
      alerta('aviso', { type: 'mem_high', ts: 9 }),
      alerta('grave', { type: 'service_down', severity: 'critical', ts: 2 }),
    ];
    expect(agruparAlertas(lista).map((g) => g.type)).toEqual(['service_down', 'mem_high', 'cpu_high']);
  });

  it('no mezcla gravedades ni agrupa un tipo sin nombre', () => {
    expect(agruparAlertas([alerta('a'), alerta('b', { severity: 'critical' })])).toHaveLength(2);
    expect(agruparAlertas([alerta('a', { type: 'algo_nuevo', nombre: null }), alerta('b', { type: 'algo_nuevo', nombre: null })])).toHaveLength(2);
  });
});
