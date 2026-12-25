import { describe, expect, it } from 'vitest';
import { coincide, normalizar } from '../src/busqueda';
import { COLUMNAS_CUENTAS, buscarCuentas, contarCuentas, estadoDeCuenta, filtrarCuentas, filtroCuentaDe, recursoMasLleno } from '../src/cuentas';
import { Columna, alPulsar, leerOrden, opcionActual, opcionesDeOrden, ordenarPor, sentidoDe, textoDeOrden } from '../src/orden';
import type { Workspace } from '../src/types';

interface Fila {
  nombre: string;
  importe: number | null;
}
const COLUMNAS: readonly Columna<Fila>[] = [
  { clave: 'cliente', texto: 'Cliente', tipo: 'texto', valor: (f) => f.nombre },
  { clave: 'importe', texto: 'Importe', tipo: 'numero', valor: (f) => f.importe },
];
const FILAS: Fila[] = [
  { nombre: 'Óptica 10', importe: 5 },
  { nombre: 'Zapatería', importe: null },
  { nombre: 'Óptica 9', importe: 20 },
  { nombre: 'academia', importe: 5 },
];
const nombres = (pedido: string) => ordenarPor(FILAS, leerOrden(pedido, COLUMNAS, 'importe')).map((f) => f.nombre);

describe('orden de una lista', () => {
  it('ordena los textos sin fijarse en tildes ni mayúsculas, y los números dentro del texto', () => {
    expect(nombres('cliente')).toEqual(['academia', 'Óptica 9', 'Óptica 10', 'Zapatería']);
    expect(nombres('-cliente')).toEqual(['Zapatería', 'Óptica 10', 'Óptica 9', 'academia']);
  });

  it('deja al final lo que no tiene valor, en los dos sentidos, y no mueve los empates', () => {
    expect(nombres('importe')).toEqual(['Óptica 9', 'Óptica 10', 'academia', 'Zapatería']);
    expect(nombres('-importe')).toEqual(['Óptica 10', 'academia', 'Óptica 9', 'Zapatería']);
  });

  it('ignora una columna que no existe y no escribe en la dirección el orden inicial', () => {
    expect(leerOrden('iban', COLUMNAS, 'importe')).toMatchObject({ clave: 'importe', inverso: false, valor: '' });
    expect(leerOrden('importe', COLUMNAS, 'importe').valor).toBe('');
    expect(leerOrden('-importe', COLUMNAS, 'importe').valor).toBe('-importe');
  });

  it('un clic pone el orden de la columna y el siguiente, el contrario', () => {
    const inicial = leerOrden(null, COLUMNAS, 'importe');
    expect(sentidoDe(inicial, 'importe')).toBe('desc');
    expect(sentidoDe(inicial, 'cliente')).toBeNull();
    expect(alPulsar(inicial, 'cliente')).toBe('cliente');
    expect(alPulsar(inicial, 'importe')).toBe('-importe');
    expect(alPulsar(leerOrden('-importe', COLUMNAS, 'importe'), 'importe')).toBe('importe');
  });

  it('dice cada orden con palabras y la opción puesta está en el desplegable', () => {
    const orden = leerOrden('-cliente', COLUMNAS, 'importe');
    expect(opcionesDeOrden(orden).map((o) => o.valor)).toEqual(['cliente', '-cliente', 'importe', '-importe']);
    expect(opcionActual(orden)).toBe('-cliente');
    expect(textoDeOrden(orden, '-cliente')).toBe('Cliente: de la Z a la A');
    expect(textoDeOrden(orden, 'importe')).toBe('Importe: de mayor a menor');
  });
});

describe('búsqueda', () => {
  it('encuentra todas las palabras en cualquier campo, sin tildes ni mayúsculas', () => {
    expect(normalizar('  Peluquería ÑANDÚ ')).toBe('peluqueria nandu');
    expect(coincide(['Óptica Mirador', 'B12345674', null], 'mirador optica')).toBe(true);
    expect(coincide(['Óptica Mirador', 'B12345674'], 'optica b123')).toBe(true);
    expect(coincide(['Óptica Mirador'], 'optica luna')).toBe(false);
    expect(coincide(['Óptica Mirador'], '   ')).toBe(true);
  });
});

const cuenta = (name: string, extra: Partial<Workspace> = {}): Workspace =>
  ({
    name,
    slug: name.toLowerCase(),
    status: 'active',
    created_at: 0,
    quota: { cpuCores: 2, memoryMb: 2048, diskMb: 10_000 },
    allocation: { cpuCores: 0, memoryMb: 0, diskMb: 0 },
    over: { cpu: false, memory: false, disk: false },
    ...extra,
  }) as unknown as Workspace;

describe('cuentas y clientes', () => {
  const cuentas = [
    cuenta('Bar', { allocation: { cpuCores: 1, memoryMb: 512, diskMb: 0 } } as Partial<Workspace>),
    cuenta('Academia', { status: 'suspended' } as Partial<Workspace>),
    cuenta('Cafetería', {
      allocation: { cpuCores: 1, memoryMb: 3072, diskMb: 0 },
      over: { cpu: false, memory: true, disk: false },
      billing_tax_id: 'B12345674',
    } as unknown as Partial<Workspace>),
  ];

  it('cada filtro cuenta lo mismo que enseña', () => {
    expect(contarCuentas(cuentas)).toEqual({ '': 3, activas: 2, suspendidas: 1, terminadas: 0, cuota: 1 });
    expect(filtrarCuentas(cuentas, 'cuota').map((c) => c.name)).toEqual(['Cafetería']);
    expect(filtroCuentaDe('inventado')).toBe('');
  });

  it('una cuenta con el contrato terminado no cuenta como activa ni como suspendida', () => {
    const at = Date.parse('2027-02-01T12:00:00Z');
    const fin = (ended: boolean, status = 'active') => cuenta('Óptica', { status, contract_end: { at, ended, downloadUntil: at } } as Partial<Workspace>);
    expect(estadoDeCuenta(cuenta('Bar'))).toEqual({ tone: 'ok', label: 'Activa', normal: true });
    expect(estadoDeCuenta(fin(true, 'suspended')).label).toBe('Contrato terminado');
    expect(estadoDeCuenta(fin(false)).label).toBe('Termina el 1 feb 2027');
    expect(estadoDeCuenta(fin(false, 'suspended')).label).toBe('Suspendida');
    expect(contarCuentas([fin(true), fin(true, 'suspended'), fin(false)])).toEqual({ '': 3, activas: 1, suspendidas: 0, terminadas: 2, cuota: 0 });
  });

  it('busca por nombre y por NIF', () => {
    expect(buscarCuentas(cuentas, 'cafeteria').map((c) => c.name)).toEqual(['Cafetería']);
    expect(buscarCuentas(cuentas, 'b12345674').map((c) => c.name)).toEqual(['Cafetería']);
  });

  it('ordena por el recurso más lleno', () => {
    expect(recursoMasLleno(cuentas[2])).toEqual({ nombre: 'RAM', pct: 150 });
    expect(ordenarPor(cuentas, leerOrden('uso', COLUMNAS_CUENTAS, 'nombre')).map((c) => c.name)).toEqual(['Cafetería', 'Bar', 'Academia']);
  });

  it('con cuota ampliable, el tope es el techo y no la cuota', () => {
    const ampliable = cuenta('Tienda', {
      allocation: { cpuCores: 3, memoryMb: 0, diskMb: 0 },
      consumption: { cap: { cpuCores: 4, memoryMb: 4096 } },
    } as unknown as Partial<Workspace>);
    expect(recursoMasLleno(ampliable)).toEqual({ nombre: 'CPU', pct: 75 });
  });

  it('una cuenta sin cuota que ya usa algo no divide entre cero', () => {
    const sinCuota = cuenta('Sin cuota', { quota: { cpuCores: 0, memoryMb: 0, diskMb: 0 }, allocation: { cpuCores: 1, memoryMb: 0, diskMb: 0 } } as Partial<Workspace>);
    expect(recursoMasLleno(sinCuota)).toEqual({ nombre: 'CPU', pct: 150 });
  });
});
