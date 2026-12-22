import { describe, expect, it } from 'vitest';
import { EstadoDatos, Supresion, avisoArchivados, pasosDe, pideRenuncia, queQueda, textoBorradoReal, textoFin, textoOfertas, textoStripe, viasPosibles } from '../src/datosCliente';

const DIA = 86_400_000;
const AHORA = Date.UTC(2027, 0, 20, 12);
const estado = (e: Partial<EstadoDatos> = {}): EstadoDatos => ({ finContrato: AHORA - DIA, descargaHasta: AHORA + 29 * DIA, deuda: false, archivadosQueSeBorran: 0, supresion: null, ...e });
const supresion = (s: Partial<Supresion> = {}): Supresion => ({
  estado: 'hecha', motivo: null, pasos: {}, deuda: false, anonimizada: true, pedidaEn: 1, hechaEn: 2, certificadoEn: 3, certificadoEnEspera: false, borradoRealEn: null, borradoRealFalta: null, cobroCerradoEn: null, stripe: null, ...s,
});

describe('pestaña «Datos» de la cuenta', () => {
  it('durante el plazo de descarga solo lo puede pedir el cliente, y se ofrece anotar su renuncia', () => {
    expect(viasPosibles(estado(), AHORA).map((v) => v.key)).toEqual(['correo_cuenta', 'sesion_cliente']);
    expect(pideRenuncia(estado(), AHORA)).toBe(true);
  });

  it('terminado el plazo, se puede suprimir sin que lo pida y sin renuncia', () => {
    const e = estado({ descargaHasta: AHORA - 1 });
    expect(viasPosibles(e, AHORA)[0].key).toBe('fin_contrato');
    expect(pideRenuncia(e, AHORA)).toBe(false);
  });

  it('dice qué se conserva según la deuda y las facturas', () => {
    expect(queQueda(supresion({ deuda: true }))).toContain('importe pendiente');
    expect(queQueda(supresion({ deuda: true, cobroCerradoEn: 5 }))).not.toContain('importe pendiente');
    expect(queQueda(supresion({ anonimizada: false }))).toBe('La cuenta se ha eliminado.');
  });

  it('el certificado en espera dice qué falta por borrar o desde cuándo no queda nada', () => {
    const espera = { certificadoEn: null, certificadoEnEspera: true };
    expect(textoBorradoReal(supresion())).toBeNull();
    expect(textoBorradoReal(supresion({ ...espera, borradoRealFalta: 'Mailway no responde.' }))).toBe('El certificado espera al borrado completo. Mailway no responde.');
    expect(textoBorradoReal(supresion({ ...espera, borradoRealEn: AHORA }))).toContain('ya no están en ningún fichero');
  });

  it('la ficha de Stripe: nada si no tenía, y el motivo si está pendiente', () => {
    expect(textoStripe(supresion())).toBeNull();
    expect(textoStripe(supresion({ stripe: { eliminada: true, motivo: null } }))).toContain('se ha eliminado');
    expect(textoStripe(supresion({ stripe: { eliminada: false, motivo: 'Tiene una disputa abierta en Stripe.' } }))).toContain('disputa abierta');
  });

  it('avisa de los documentos archivados que se van a borrar', () => {
    expect(avisoArchivados(0)).toBeNull();
    expect(avisoArchivados(1)).toContain('1 documento archivado que no prueba un contrato');
    expect(avisoArchivados(3)).toContain('3 documentos archivados que no prueban un contrato');
  });

  it('los pasos que faltan salen pendientes', () => {
    expect(pasosDe(supresion({ pasos: { correo: { hecho: true } } })).map((p) => p.hecho)).toEqual([true, false, false]);
  });

  it('dice si se le pueden recomendar otros servicios', () => {
    expect(textoOfertas({ state: 'sin_informar', at: null })).toBe('Todavía no hemos informado al cliente. Solo podemos recomendarle otros servicios si pregunta.');
    expect(textoOfertas({ state: 'informado', at: AHORA })).toMatch(/^Informamos al cliente el .+, así que podemos recomendarle otros servicios\.$/);
    expect(textoOfertas({ state: 'sin_ofertas', at: AHORA })).toMatch(/^El cliente pidió el .+ no recibir recomendaciones de otros servicios\.$/);
  });

  it('el texto del contrato dice si sigue activo o hasta cuándo se descarga', () => {
    expect(textoFin(estado({ finContrato: null, descargaHasta: null }))).toBe('El contrato sigue activo.');
    expect(textoFin(estado())).toMatch(/terminado el .+ hasta el /);
  });
});
