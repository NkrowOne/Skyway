import { describe, expect, it } from 'vitest';
import { cuando, datosDeCabecera, duracion, estadoDeFila, hiloDe, iniciales, nombreDelDia, plazoDeRespuesta, quienEs, rapidasPara, explicacionDeArchivo, resumenDeFila, sinFirma, type Archivo, type Fila } from '../src/components/whatsapp/datos';

const MIN = 60_000;
const AHORA = new Date(2026, 11, 23, 11, 0).getTime();

const fila = (f: Partial<Fila> = {}): Fila => ({
  id: 'c1', numero: '+34 6•• ••• 418', nombrePerfil: 'Carmen', estado: 'persona', motivo: null, avisosWhatsapp: true, salidasSinConfirmar: 0,
  cuenta: { id: 'w1', codigo: 'NB-4HT8', nombre: 'Floristería Azahar' }, negocio: null, ultimoMensaje: AHORA, ultimoDelCliente: AHORA, ultimoTexto: 'Hola', ultimoAutor: 'cliente', enVentana: true,
  monton: 'por_responder', prioritaria: false, esperaDesde: AHORA - 26 * MIN, noLeida: true, ventanaHasta: AHORA + 23 * 60 * MIN, etiquetas: [], tema: null, mantenerAbierta: false,
  recordatorioEnviado: null, recordatorioPrevisto: null, cierrePrevisto: null, cerrada: null, ...f,
});

describe('bandeja de WhatsApp: lo que se lee en la lista', () => {
  it('nombra a quien escribe por su cuenta, su negocio, su perfil o su número', () => {
    expect(quienEs(fila())).toBe('Floristería Azahar');
    expect(quienEs(fila({ cuenta: null, negocio: 'Panadería Lucero' }))).toBe('Panadería Lucero');
    expect(quienEs(fila({ cuenta: null }))).toBe('Carmen');
    expect(quienEs(fila({ cuenta: null, nombrePerfil: null }))).toBe('+34 6•• ••• 418');
  });

  it('no repite el teléfono bajo el nombre cuando ya es el título', () => {
    expect(datosDeCabecera(fila())).toBe('Cliente · NB-4HT8 · Carmen');
    expect(datosDeCabecera(fila({ cuenta: null }))).toBe('Sin identificar · +34 6•• ••• 418');
    expect(datosDeCabecera(fila({ cuenta: null, nombrePerfil: null }))).toBe('Sin identificar');
  });

  it('saca las iniciales de las palabras que importan', () => {
    expect(iniciales('Floristería Azahar')).toBe('FA');
    expect(iniciales('Bar de la Plaza')).toBe('BP');
    expect(iniciales('óptica')).toBe('Ó');
    expect(iniciales('+34 6•• ••• 418')).toBe('');
  });

  it('en rojo lo prioritario y lo que espera más de una hora', () => {
    expect(estadoDeFila(fila(), AHORA)).toEqual({ tone: 'warn', label: 'Espera 26 min' });
    expect(estadoDeFila(fila({ esperaDesde: AHORA - 94 * MIN }), AHORA)).toEqual({ tone: 'err', label: 'Espera 1 h' });
    expect(estadoDeFila(fila({ prioritaria: true, esperaDesde: AHORA }), AHORA)).toEqual({ tone: 'err', label: 'Espera 1 min' });
  });

  it('quita la firma que lleva cada respuesta del equipo, solo al principio', () => {
    expect(sinFirma('Equipo de Nubimio: Ya está cambiado.')).toBe('Ya está cambiado.');
    expect(sinFirma('*Equipo de Nubimio:*\nYa está cambiado.')).toBe('Ya está cambiado.');
    expect(sinFirma('Escribe al Equipo de Nubimio: hola@ejemplo.test')).toBe('Escribe al Equipo de Nubimio: hola@ejemplo.test');
  });

  it('en espera, dice cuándo se cierra o que no se cierra', () => {
    expect(estadoDeFila(fila({ monton: 'en_espera', cierrePrevisto: new Date(2026, 11, 24, 12, 25).getTime() }), AHORA)).toEqual({ tone: 'info', label: 'Cierre mañana, 12:25' });
    expect(estadoDeFila(fila({ monton: 'en_espera' }), AHORA)).toEqual({ tone: 'neutral', label: 'Sin cierre automático' });
    expect(estadoDeFila(fila({ monton: 'resueltas' }), AHORA)).toBeNull();
  });

  it('un mensaje sin texto es un archivo', () => {
    expect(resumenDeFila(fila({ ultimoTexto: '' }))).toBe('Archivo');
    expect(resumenDeFila(fila({ ultimoTexto: 'Hecho', ultimoAutor: 'persona' }))).toBe('Equipo: Hecho');
    expect(resumenDeFila(fila({ ultimoTexto: 'Hola', ultimoAutor: 'sistema' }))).toBe('Automático: Hola');
  });

  it('un archivo que espera sitio no dice que se está descargando', () => {
    const a = { estado: 'pendiente', motivo: null } as Archivo;
    expect(explicacionDeArchivo(a)).toBe('Descargando…');
    expect(explicacionDeArchivo({ ...a, motivo: 'sin_sitio' })).toBe('Sin espacio en este momento. Se intentará de nuevo automáticamente.');
  });
});

describe('bandeja de WhatsApp: tiempos', () => {
  it('escribe las duraciones', () => {
    expect([0, 59 * MIN, 60 * MIN, 94 * MIN, 25 * 60 * MIN, 50 * 60 * MIN].map(duracion)).toEqual(['1 min', '59 min', '1 h', '1 h 34 min', '1 día', '2 días']);
  });

  it('separa por días de calendario, no por 24 horas', () => {
    expect(nombreDelDia(new Date(2026, 11, 23, 0, 5).getTime(), AHORA)).toBe('Hoy');
    expect(nombreDelDia(new Date(2026, 11, 22, 23, 55).getTime(), AHORA)).toBe('Ayer');
    expect(nombreDelDia(new Date(2026, 11, 20, 10, 0).getTime(), AHORA)).toBe('Domingo');
    expect(nombreDelDia(new Date(2026, 10, 12, 10, 0).getTime(), AHORA)).toBe('12 de noviembre');
    expect(cuando(new Date(2026, 11, 26, 9, 34).getTime(), AHORA)).toBe('sábado, 9:34');
  });

  it('avisa cuando quedan menos de dos horas para contestar sin plantilla', () => {
    expect(plazoDeRespuesta(AHORA + 23.5 * 60 * MIN, AHORA)).toEqual({ queda: '23 h', justo: false });
    expect(plazoDeRespuesta(AHORA + 78 * MIN, AHORA)).toEqual({ queda: '1 h 18 min', justo: true });
    expect(plazoDeRespuesta(AHORA - 1, AHORA)).toBeNull();
    expect(plazoDeRespuesta(null, AHORA)).toBeNull();
  });
});

describe('bandeja de WhatsApp: conversación', () => {
  it('junta mensajes, notas y envíos por fecha, con un separador por día', () => {
    const m = (id: string, fecha: number) => ({ id, direccion: 'in' as const, autor: 'cliente', tipo: 'texto', texto: id, fecha });
    const h = hiloDe({ mensajes: [m('a', AHORA - 24 * 60 * MIN), m('b', AHORA)], notas: [{ id: 'n', texto: '', autor: '', fecha: AHORA - 1 }], envios: [{ id: 'e', tipo: 'respuesta', texto: '', fecha: AHORA + 1, sale: null, estado: 'enviando' }] });
    expect(h.map((e) => (e.clase === 'dia' ? 'día' : e.id))).toEqual(['día', 'a', 'día', 'n', 'b', 'e']);
  });

  it('ofrece las respuestas rápidas solo mientras se escribe el atajo', () => {
    const todas = [{ atajo: 'dns', titulo: 'Registros DNS', texto: '' }, { atajo: 'pago', titulo: 'Pago recibido', texto: '' }];
    expect(rapidasPara('/', todas)).toHaveLength(2);
    expect(rapidasPara('/pa', todas).map((r) => r.atajo)).toEqual(['pago']);
    expect(rapidasPara('/recib', todas).map((r) => r.atajo)).toEqual(['pago']);
    expect(rapidasPara('/pago ya está', todas)).toEqual([]);
    expect(rapidasPara('y/o', todas)).toEqual([]);
  });
});
