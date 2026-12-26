import { describe, expect, it } from 'vitest';
import { Anualidad, EstadoDatos, Supresion, accionRecepcion, avisoArchivados, ayudaDeLaFecha, efectosDeAnular, efectosDeLaRecepcion, efectosDelFin, fechaInicial, pasosDe, pideRenuncia, queQueda, pideDireccion, textoBorradoReal, textoFin, textoOfertas, textoStripe, viasPosibles } from '../src/datosCliente';
import { fmtDate } from '../src/utils';

const DIA = 86_400_000;
const AHORA = Date.UTC(2027, 0, 20, 12);
const estado = (e: Partial<EstadoDatos> = {}): EstadoDatos => ({
  finContrato: AHORA - DIA, finPrevisto: null, finMaximo: '2028-01-20', pagadoHasta: null, fechaPropuesta: null, recepcion: null, aviso: { correo: 'ana@cliente.test', buzonPropio: false, elegida: null }, servicios: { web: true, correo: true, ia: false }, retirados: true, avisado: true, anualidades: [], impago: false,
  descargaHasta: AHORA + 29 * DIA, deuda: false, archivadosQueSeBorran: 0, supresion: null, ...e,
});
const anual = (a: Partial<Anualidad> = {}): Anualidad => ({ nombre: 'Web', venceAt: Date.UTC(2027, 0, 25), dominio: false, anualCents: 36500, facturada: null, ...a });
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
    // Sin el aviso, el plazo del cliente no ha empezado: una fecha sería falsa.
    const sinAvisar = textoFin(estado({ avisado: false, recepcion: { cerradaAt: null, aplicada: true } }));
    expect(sinAvisar).toContain('El plazo de descarga empieza cuando el cliente reciba el aviso.');
    expect(sinAvisar).not.toContain('hasta el');
  });

  it('con fecha de fin, o terminado con los servicios en marcha, el estado lo dice', () => {
    expect(textoFin(estado({ finContrato: null, finPrevisto: AHORA + 5 * DIA }))).toContain('Hasta ese día, los servicios siguen activos.');
    expect(textoFin(estado({ retirados: false }))).toContain('Los servicios siguen activos.');
    expect(textoFin(estado())).not.toContain('siguen activos');
  });

  it('antes de confirmar el fin dice qué se retira, cuándo y hasta cuándo se descarga', () => {
    const activa = estado({ finContrato: null, descargaHasta: null, retirados: false, avisado: false, anualidades: [anual()], pagadoHasta: '2027-01-24' });
    const hoy = efectosDelFin(activa, null, AHORA).join('\n');
    expect(hoy).toMatch(/^Ahora, la web deja de estar publicada y se cierra el acceso a los buzones\. No se elimina nada\./);
    expect(hoy).not.toMatch(/IA|cuota anual/);
    expect(hoy).toMatch(/El cliente tiene pagado hasta el .+\. Termina antes solo si lo ha solicitado por escrito\./);
    expect(efectosDelFin(activa, '2027-01-30', AHORA).join('\n')).toMatch(/La cuota anual «Web» vence el .+\. No se factura, porque la baja se ha solicitado antes\./);
    expect(efectosDelFin(activa, '2027-01-30', AHORA).join('\n')).not.toContain('tiene pagado hasta');
    expect(efectosDelFin(activa, '2027-01-24', AHORA).join('\n')).not.toMatch(/La cuota anual|tiene pagado hasta/);
    // Un contrato que ya había terminado solo retira lo que seguía en marcha.
    expect(efectosDelFin(estado({ retirados: false }), null, AHORA).join('\n')).not.toContain('Se cancelan el plan');
    expect(efectosDelFin(estado({ finContrato: null, servicios: { web: false, correo: false, ia: false } }), null, AHORA)[0]).toBe('El contrato termina ahora. No se elimina nada.');
  });

  it('al retirar los servicios de un contrato ya terminado y avisado, el plazo de descarga es el que ya corre', () => {
    const plazo = (e: Partial<EstadoDatos>) => efectosDelFin(estado({ retirados: false, ...e }), null, AHORA).find((t) => t.includes('descargar'));
    expect(plazo({ descargaHasta: AHORA + 5 * DIA })).toBe(`El cliente puede descargar sus datos hasta el ${fmtDate(AHORA + 5 * DIA)}.`);
    expect(plazo({ descargaHasta: AHORA - 10 * DIA })).toBe(`El plazo del cliente para descargar sus datos terminó el ${fmtDate(AHORA - 10 * DIA)}.`);
    // Con fecha, el contrato termina al acabar ese día y los 30 cuentan desde el siguiente. La de hoy termina ahora.
    const conFecha = (dia: string) => efectosDelFin(estado({ finContrato: null, retirados: false, avisado: false, descargaHasta: null }), dia, AHORA - 3 * 3_600_000).find((t) => t.includes('descargar'));
    expect(conFecha('2027-01-25')).toContain(fmtDate(Date.UTC(2027, 1, 25)));
    expect(conFecha('2027-01-20')).toContain(fmtDate(Date.UTC(2027, 1, 19)));
    // Sin avisar, los 30 días cuentan desde el aviso, que sale ahora.
    expect(plazo({ avisado: false, descargaHasta: AHORA - 10 * DIA })).toBe(`El cliente puede descargar sus datos hasta el ${fmtDate(AHORA + 30 * DIA)}.`);
  });

  it('al cambiar la fecha, la ayuda habla de la guardada y no de la propuesta', () => {
    const con = (e: Partial<EstadoDatos>) => ayudaDeLaFecha(estado({ finContrato: null, descargaHasta: null, retirados: false, avisado: false, ...e }));
    expect(con({ pagadoHasta: '2027-06-24', fechaPropuesta: '2027-06-24' })).toContain('La fecha propuesta es el final');
    expect(con({ pagadoHasta: '2027-01-24', fechaPropuesta: '2027-02-19' })).toContain('La fecha propuesta da al cliente 30 días');
    expect(con({ pagadoHasta: '2027-01-24', fechaPropuesta: '2027-02-19', finPrevisto: AHORA + 5 * DIA })).toBe(`La fecha guardada es el ${fmtDate(AHORA + 5 * DIA)}. Sin fecha, el contrato termina ahora.`);
    expect(con({})).toContain('dentro de un año');
  });

  it('se abre con la fecha guardada o la propuesta, y sin servicios que retirar, vacía', () => {
    const activa = estado({ finContrato: null, descargaHasta: null, retirados: false, avisado: false, fechaPropuesta: '2027-02-19' });
    expect(fechaInicial(activa)).toBe('2027-02-19');
    expect(fechaInicial({ ...activa, finPrevisto: AHORA + 5 * DIA })).toBe('2027-01-25');
    expect(fechaInicial({ ...activa, servicios: { web: false, correo: false, ia: false } })).toBe('');
    expect(fechaInicial({ ...activa, fechaPropuesta: null })).toBe('');
  });

  it('la recepción de correo se cierra y se abre durante el plazo de descarga, y el estado lo dice', () => {
    const con = (cerradaAt: number | null, aplicada = true, e: Partial<EstadoDatos> = {}) => estado({ recepcion: { cerradaAt, aplicada }, ...e });
    expect(accionRecepcion(estado(), AHORA)).toBeNull();
    expect(accionRecepcion(con(null), AHORA)).toBe('cerrar');
    expect(accionRecepcion(con(AHORA), AHORA)).toBe('abrir');
    // El último día del plazo todavía cuenta; el siguiente, no.
    expect(accionRecepcion(con(AHORA), AHORA + 29 * DIA)).toBe('abrir');
    expect(accionRecepcion(con(AHORA), AHORA + 30 * DIA)).toBeNull();
    expect(textoFin(con(null))).toContain('Sus buzones reciben correo hasta esa fecha.');
    expect(textoFin(con(AHORA))).toContain(`Sus buzones no reciben correo desde el ${fmtDate(AHORA)}.`);
    expect(textoFin(con(AHORA, false))).toContain('se está cerrando');
    expect(textoFin(con(null, false))).toContain('se está abriendo');
    expect(efectosDeLaRecepcion('cerrar', con(null))[0]).toContain('recibirán un aviso de error');
    expect(efectosDeLaRecepcion('abrir', con(AHORA))[0]).toContain(fmtDate(AHORA + 29 * DIA));
    // Con el dominio ya en otro proveedor, dice cuándo se cierran o por qué se cerraron.
    const fuera = (cerradaAt: number | null) => estado({ recepcion: { cerradaAt, aplicada: true, cierreAt: AHORA } });
    expect(textoFin(fuera(null))).toContain(`Su dominio ya recibe el correo en otro proveedor: sus buzones dejarán de recibir correo el ${fmtDate(AHORA)}.`);
    expect(textoFin(fuera(AHORA))).toContain(`desde el ${fmtDate(AHORA)}, porque su dominio ya usa otro proveedor.`);
    // Si el plazo de descarga acaba antes, manda el plazo.
    expect(textoFin(estado({ recepcion: { cerradaAt: null, aplicada: true, cierreAt: AHORA + 30 * DIA } }))).toContain('Sus buzones reciben correo hasta esa fecha.');
    // Cerrados antes a petición del cliente: el motivo es otro.
    expect(textoFin(fuera(AHORA - DIA))).not.toContain('proveedor');
    expect(efectosDeLaRecepcion('abrir', fuera(AHORA)).join(' ')).toContain('a los tres días');
    expect(efectosDeLaRecepcion('abrir', con(AHORA)).join(' ')).not.toContain('a los tres días');
  });

  it('pasados los 30 días del traslado, dice cuántos paga el cliente y cuánto', () => {
    const con = (a: Partial<Anualidad>, dia: string) => efectosDelFin(estado({ finContrato: null, anualidades: [anual(a)] }), dia, AHORA).filter((x) => x.includes('«Web»'));
    expect(con({}, '2027-02-23')[0]).toContain('No se factura, porque la baja se ha solicitado antes.');
    expect(con({}, '2027-03-05')[0]).toMatch(/tras 30 días sin coste, el cliente paga 10 días, 10,00\s€ \+ IVA\.$/);
    // El dominio se renueva si los servicios lo necesitan; después de la fecha, no.
    expect(con({ dominio: true }, '2027-01-30')[0]).toContain('su renovación se factura');
    expect(con({ dominio: true }, '2027-01-22')).toEqual([]);
    expect(con({ dominio: true, facturada: 'F-9' }, '2027-01-22')[0]).toContain('F-9');
  });

  it('pide otra dirección solo si el cliente no podría leer el aviso y todavía no lo tiene', () => {
    const propio = { correo: null, buzonPropio: true, elegida: null };
    expect(pideDireccion(estado({ avisado: false }))).toBe(false);
    expect(pideDireccion(estado({ avisado: false, aviso: propio }))).toBe(true);
    expect(pideDireccion(estado({ avisado: false, aviso: { ...propio, correo: 'titular@otro.test' } }))).toBe(true);
    expect(pideDireccion(estado({ avisado: true, aviso: propio }))).toBe(false);
  });

  it('antes de anularlo dice cuándo se puede, qué vuelve y que con un impago espera al pago', () => {
    expect(efectosDeAnular(estado({ finContrato: null, finPrevisto: AHORA }))).toEqual([
      'Anula el fin solo si el cliente lo ha solicitado o si la fecha se puso por error.',
      'El contrato continúa sin fecha de fin, con el mismo plan y las mismas cuotas.',
    ]);
    expect(efectosDeAnular(estado())[0]).toMatch(/^Anula el fin solo/);
    expect(efectosDeAnular(estado())[2]).toBe('La web y el acceso al correo se restablecen en unos minutos.');
    expect(efectosDeAnular(estado({ servicios: { web: true, correo: false, ia: true } }))[2]).toBe('La web se restablece en unos minutos.');
    expect(efectosDeAnular(estado({ impago: true, servicios: { web: false, correo: true, ia: false } }))[2]).toBe('La cuenta está suspendida por impago: el acceso al correo se restablece al registrar el pago.');
    expect(efectosDeAnular(estado({ servicios: { web: false, correo: false, ia: false } }))).toHaveLength(2);
  });
});
