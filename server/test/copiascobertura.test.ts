import assert from 'node:assert/strict';
import { it } from 'vitest';
import { evaluarCoberturaCopias, RESTAURACION_ATRASADA_MS } from '../src/copiascobertura';
const AHORA = Date.parse('2026-12-25T10:00:00Z');
const H = 3600_000;
const iso = (n: number) => new Date(n).toISOString();
const base = { configuradas: true, programacion: { activa: true, horaria: true } };

it('no presupone Mailway cuando no se ha observado ninguna copia de correo', () => {
  const x = evaluarCoberturaCopias(base, null, AHORA);
  assert.equal(x.correo.programada, false);
  assert.equal(x.restauracion.programada, true);
  assert.equal(x.restauracion.fin, null);
});
it('si desaparece la marca de correo conserva la evidencia histórica sin renovar su fecha', () => {
  const anterior = AHORA - 4*H;
  const x = evaluarCoberturaCopias(base, anterior, AHORA);
  assert.equal(x.correo.programada, true);
  assert.equal(x.correo.fin, anterior);
  assert.equal(x.correo.id, null);
  const nuevo = evaluarCoberturaCopias({ ...base, ultimaHorariaCorreo: { id: '20261225-090000', fin: iso(AHORA-H) } }, anterior, AHORA);
  assert.equal(nuevo.correo.fin, AHORA-H);
  assert.equal(nuevo.observadoCorreo, AHORA-H);
});
it('desactivar el horario, la diaria o la pausa deliberada no equivale a fallo', () => {
  const previo = AHORA-4*H;
  const sinHorario = evaluarCoberturaCopias({ ...base, programacion: { activa: true, horaria: false } }, previo, AHORA);
  assert.equal(sinHorario.correo.programada,false);
  const pausado = evaluarCoberturaCopias({ ...base, sinCopias: { desde: iso(AHORA-H) } }, previo, AHORA);
  assert.equal(pausado.correo.programada,false);
  assert.equal(pausado.restauracion.programada,false);
  assert.equal(evaluarCoberturaCopias({configuradas:false},previo,AHORA).restauracion.programada,false);
});
it('una marca futura fuera de tolerancia es desconocida, no evidencia nueva', () => {
  const anterior=AHORA-4*H;
  const x=evaluarCoberturaCopias({ ...base,
    ultimaHorariaCorreo:{ id:'20261225-110000',fin:iso(AHORA+H) },
    ultimaPruebaRestauracion:{ fecha:iso(AHORA+H),resultado:'correcta' },
  },anterior,AHORA);
  assert.equal(x.relojInvalido,true);
  assert.equal(x.correo.fin,anterior);
  assert.equal(x.restauracion.fin,null);
  assert.equal(evaluarCoberturaCopias({ ...base,sinCopias:{desde:iso(AHORA+H)} },anterior,AHORA).restauracion.programada,true);
});
it('restauración reciente fallida y fecha anterior son evidencias distintas de una copia diaria',()=>{
  const antes=AHORA-RESTAURACION_ATRASADA_MS-H;
  const x=evaluarCoberturaCopias({...base,ultimaPruebaRestauracion:{fecha:iso(antes),resultado:'fallida'}},null,AHORA);
  assert.equal(x.restauracion.fin,antes);
  assert.equal(x.restauracion.fallida,true);
  assert.equal(RESTAURACION_ATRASADA_MS,35*24*H);
});
