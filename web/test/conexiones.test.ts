import { describe, expect, it } from 'vitest';
import { type Conexion, ESTADO_CONEXION, type EstadoConexion, ordenarConexiones, ultimaComprobacion } from '../src/conexiones';

const de = (id: string, estado: EstadoConexion, comprobadaEn: number | null = null): Conexion => ({
  id,
  grupo: 'ia',
  nombre: id,
  para: '',
  estado,
  detalle: null,
  comprobadaEn,
  enlace: '/settings',
});
const ids = (lista: Conexion[]) => lista.map((c) => c.id);

describe('ordenarConexiones', () => {
  it('primero los errores y después lo que falta; lo opcional, aparte', () => {
    const r = ordenarConexiones([de('a', 'conectada'), de('b', 'opcional'), de('c', 'falta'), de('d', 'error'), de('e', 'sin_comprobar'), de('f', 'pruebas')]);
    expect(ids(r.porRevisar)).toEqual(['d', 'c']);
    expect(ids(r.activas)).toEqual(['a', 'e', 'f']);
    expect(ids(r.opcionales)).toEqual(['b']);
  });

  it('cada estado tiene su sitio y su nombre: ninguna conexión se queda sin enseñar', () => {
    const estados = Object.keys(ESTADO_CONEXION) as EstadoConexion[];
    const r = ordenarConexiones(estados.map((e) => de(e, e)));
    expect([...ids(r.porRevisar), ...ids(r.activas), ...ids(r.opcionales)].sort()).toEqual([...estados].sort());
  });
});

describe('ultimaComprobacion', () => {
  it('la más reciente, o ninguna', () => {
    expect(ultimaComprobacion([de('a', 'conectada', 10), de('b', 'error', 30), de('c', 'opcional')])).toBe(30);
    expect(ultimaComprobacion([de('c', 'opcional')])).toBeNull();
    expect(ultimaComprobacion([])).toBeNull();
  });
});
