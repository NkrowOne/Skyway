import { fmtBytes, type Tone } from '../../utils';
import { sinFormato, type Forma } from './formato';

/*
 * Lo que devuelve la bandeja del WhatsApp (`server/src/whatsappbandeja.ts`) y cómo se
 * dice en pantalla. Sin React, para poder probarlo.
 */

export type Monton = 'por_responder' | 'en_espera' | 'asistente' | 'resueltas';

export const MONTONES: readonly { key: Monton; label: string }[] = [
  { key: 'por_responder', label: 'Por responder' },
  { key: 'en_espera', label: 'En espera' },
  { key: 'asistente', label: 'Asistente' },
  { key: 'resueltas', label: 'Resueltas' },
];

export interface Conversacion {
  id: string;
  numero: string;
  nombrePerfil: string | null;
  estado: 'bot' | 'persona' | 'cerrada';
  motivo: string | null;
  avisosWhatsapp: boolean;
  salidasSinConfirmar: number;
  cuenta: { id: string; codigo: string; nombre: string } | null;
  /** Sin cuenta: el negocio con propuesta que escribe. */
  negocio: string | null;
  ultimoMensaje: number | null;
  ultimoDelCliente: number | null;
  ultimoTexto: string;
  ultimoAutor: string;
  enVentana: boolean;
}

export interface Fila extends Conversacion {
  monton: Monton;
  /** Una reclamación o una petición sobre sus datos. */
  prioritaria: boolean;
  esperaDesde: number | null;
  noLeida: boolean;
  ventanaHasta: number | null;
  etiquetas: string[];
  tema: string | null;
  mantenerAbierta: boolean;
  recordatorioEnviado: number | null;
  recordatorioPrevisto: number | null;
  cierrePrevisto: number | null;
  cerrada: { fecha: number; por: 'persona' | 'automatico' | null } | null;
}

export interface Lista {
  conversaciones: Fila[];
  hayMas: boolean;
  recuento: Record<Monton, number>;
  etiquetas: string[];
}

export interface Archivo {
  id: string;
  clase: 'imagen' | 'sticker' | 'audio' | 'video' | 'documento';
  nombre: string | null;
  estado: 'pendiente' | 'guardado' | 'solo_nombre' | 'no_disponible' | 'eliminado';
  motivo: 'formato' | 'tamano' | 'tope' | 'sin_sitio' | 'descarga' | null;
  tipo: string | null;
  bytes: number;
}

export interface Mensaje {
  id: string;
  direccion: 'in' | 'out';
  autor: string;
  tipo: string;
  texto: string;
  /** Sus botones, su lista o sus tarjetas; null, solo texto. */
  forma?: Forma | null;
  fecha: number;
  archivo?: Archivo | null;
}

export interface Nota {
  id: string;
  texto: string;
  autor: string;
  fecha: number;
}

export interface Envio {
  id: string;
  tipo: string;
  texto: string;
  fecha: number;
  /** Cuándo sale, si espera al fin del silencio. */
  sale: number | null;
  estado: 'enviando' | 'sin_confirmar' | 'no_enviado';
}

export interface Detalle {
  conversacion: Fila;
  resumen: { texto: string; fecha: number | null } | null;
  envios: Envio[];
  notas: Nota[];
  mensajes: Mensaje[];
}

export interface RespuestaRapida {
  atajo: string;
  titulo: string;
  texto: string;
}

export interface AjustesBandeja {
  cierreAutomatico: boolean;
  recordatorio: boolean;
  recordatorioHoras: number;
  cierreHoras: number;
  textoRecordatorio: string;
  resumenAutomatico: boolean;
}

const MIN = 60_000;
const HORA = 60 * MIN;
const DIA = 24 * HORA;

/** Fuera de las 24 horas la respuesta sale en una plantilla de Meta, que no admite más. */
export const MAX_PLANTILLA = 900;
export const MAX_RESPUESTA = 3500;

/** La cuenta, el negocio que se reconoce, su nombre en WhatsApp o el número. */
export const quienEs = (c: Pick<Conversacion, 'cuenta' | 'negocio' | 'nombrePerfil' | 'numero'>): string => c.cuenta?.nombre || c.negocio || c.nombrePerfil || c.numero;

/** Quién es para Nubimio, en una palabra o dos. */
export const queEs = (c: Pick<Conversacion, 'cuenta' | 'negocio'>): string => (c.cuenta ? 'Cliente' : c.negocio ? 'Negocio con propuesta' : 'Sin identificar');

/** Lo que va bajo el nombre. Quien no tiene nombre ya lleva su teléfono de título: no se repite. */
export const datosDeCabecera = (c: Pick<Conversacion, 'cuenta' | 'negocio' | 'nombrePerfil' | 'numero'>): string =>
  [queEs(c), c.cuenta?.codigo ?? c.numero, c.cuenta && c.nombrePerfil].filter((d) => d && d !== quienEs(c)).join(' · ');

/** «FA» de «Floristería Azahar»; de un número, nada: sus cifras no son iniciales. */
export function iniciales(nombre: string): string {
  const palabras = nombre.split(/[\s·.,/-]+/).filter((p) => /^\p{L}/u.test(p));
  const utiles = palabras.filter((p) => p.length > 2);
  return (utiles.length > 1 ? utiles : palabras).slice(0, 2).map((p) => p[0]!.toLocaleUpperCase('es')).join('');
}

/** Lo que ponemos delante para que el cliente sepa que le escribe una persona. En la bandeja ya consta. */
export const sinFirma = (t: string): string => t.replace(/^\*?Equipo de Nubimio:\*?\s*/i, '');

/** «4 min», «1 h 34 min», «2 días». Nunca «0 min». */
export function duracion(ms: number): string {
  const min = Math.max(1, Math.floor(ms / MIN));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return d === 1 ? '1 día' : `${d} días`;
}

export const hora = (t: number): string => new Date(t).toLocaleTimeString('es-ES', { hour: 'numeric', minute: '2-digit' });

const diaDe = (t: number): number => new Date(t).setHours(0, 0, 0, 0);
/** Días de calendario entre dos fechas: con la hora de verano, un día dura 23 o 25 horas. */
const diasEntre = (a: number, b: number): number => Math.round((diaDe(b) - diaDe(a)) / DIA);

/** El separador de la conversación: «Hoy», «Ayer», «martes» o «12 de diciembre». */
export function nombreDelDia(t: number, ahora: number): string {
  const d = diasEntre(t, ahora);
  if (d === 0) return 'Hoy';
  if (d === 1) return 'Ayer';
  const f = new Date(t);
  if (d > 1 && d < 7) return primera(f.toLocaleDateString('es-ES', { weekday: 'long' }));
  return f.toLocaleDateString('es-ES', { day: 'numeric', month: 'long', ...(f.getFullYear() !== new Date(ahora).getFullYear() ? { year: 'numeric' } : {}) });
}

const primera = (s: string): string => s.charAt(0).toLocaleUpperCase('es') + s.slice(1);

/** Una hora que está por llegar: «hoy, 18:40», «mañana, 12:25» o «sábado, 9:34». */
export function cuando(t: number, ahora: number): string {
  const d = diasEntre(ahora, t);
  const dia = d <= 0 ? 'hoy' : d === 1 ? 'mañana' : new Date(t).toLocaleDateString('es-ES', d < 7 ? { weekday: 'long' } : { day: 'numeric', month: 'short' });
  return `${dia}, ${hora(t)}`;
}

/**
 * El estado de una fila: cuánto lleva esperando el cliente o cuándo se cierra. En rojo, lo
 * prioritario y lo que pasa de una hora (Diseño, 26-12-2026). Sin nada que decir, `null`.
 */
export function estadoDeFila(f: Fila, ahora: number): { tone: Tone; label: string } | null {
  if (f.monton === 'por_responder') {
    const espera = ahora - (f.esperaDesde ?? f.ultimoDelCliente ?? ahora);
    return { tone: f.prioritaria || espera >= HORA ? 'err' : 'warn', label: `Espera ${espera < HORA ? duracion(espera) : duracion(Math.floor(espera / HORA) * HORA)}` };
  }
  if (f.monton === 'en_espera') return f.cierrePrevisto ? { tone: 'info', label: `Cierre ${cuando(f.cierrePrevisto, ahora)}` } : { tone: 'neutral', label: 'Sin cierre automático' };
  if (f.prioritaria) return { tone: 'err', label: 'Prioritaria' };
  return null;
}

const CLASE: Record<Archivo['clase'], string> = { imagen: 'Imagen', sticker: 'Sticker', audio: 'Audio', video: 'Vídeo', documento: 'Documento' };
export const nombreDeClase = (a: Pick<Archivo, 'clase'>): string => CLASE[a.clase];

/** Por qué no se ve un archivo. */
export function explicacionDeArchivo(a: Archivo): string {
  if (a.estado === 'pendiente') return a.motivo === 'sin_sitio' ? 'Sin espacio en este momento. Se intentará de nuevo automáticamente.' : 'Descargando…';
  if (a.estado === 'eliminado') return 'Archivo eliminado. Se conservan 30 días.';
  if (a.estado === 'solo_nombre') return 'Skyway no descarga este tipo de archivo. Solicítalo por correo.';
  switch (a.motivo) {
    case 'formato':
      return 'El formato no es compatible.';
    case 'tamano':
      return `Supera el tamaño admitido${a.bytes ? ` (${fmtBytes(a.bytes)})` : ''}.`;
    case 'tope':
      return 'Este número ha superado el máximo de archivos admitido.';
    case 'sin_sitio':
      return 'No queda espacio para archivos de WhatsApp.';
    default:
      return 'No se ha podido descargar de WhatsApp.';
  }
}

/** Lo que se lee de la última línea en la lista. Un mensaje sin texto es un archivo. */
export function resumenDeFila(f: Fila): string {
  const autor = { persona: 'Equipo: ', bot: 'Asistente: ', sistema: 'Automático: ' }[f.ultimoAutor] ?? '';
  return autor + (sinFormato(sinFirma(f.ultimoTexto)).trim() || 'Archivo');
}

export type Entrada =
  | { clase: 'dia'; id: string; fecha: number }
  | { clase: 'mensaje'; id: string; fecha: number; mensaje: Mensaje }
  | { clase: 'nota'; id: string; fecha: number; nota: Nota }
  | { clase: 'envio'; id: string; fecha: number; envio: Envio };

/** Mensajes, notas y lo que está por salir, en el orden en que ocurrieron y con un separador por día. */
export function hiloDe(d: Pick<Detalle, 'mensajes' | 'notas' | 'envios'>): Entrada[] {
  const todo: Exclude<Entrada, { clase: 'dia' }>[] = [
    ...d.mensajes.map((mensaje) => ({ clase: 'mensaje' as const, id: mensaje.id, fecha: mensaje.fecha, mensaje })),
    ...d.notas.map((nota) => ({ clase: 'nota' as const, id: nota.id, fecha: nota.fecha, nota })),
    ...d.envios.map((envio) => ({ clase: 'envio' as const, id: envio.id, fecha: envio.fecha, envio })),
  ].sort((a, b) => a.fecha - b.fecha);
  const salida: Entrada[] = [];
  let dia = NaN;
  for (const e of todo) {
    if (diaDe(e.fecha) !== dia) {
      dia = diaDe(e.fecha);
      salida.push({ clase: 'dia', id: `dia-${dia}`, fecha: e.fecha });
    }
    salida.push(e);
  }
  return salida;
}

/** Las respuestas rápidas que encajan con «/pa»; con el texto ya empezado, ninguna. */
export function rapidasPara(texto: string, todas: readonly RespuestaRapida[]): RespuestaRapida[] {
  const m = /^\/(\S*)$/.exec(texto.trimEnd());
  if (!m) return [];
  const busca = llano(m[1]!);
  return todas.filter((r) => llano(r.atajo).startsWith(busca) || llano(r.titulo).includes(busca));
}

const llano = (t: string): string => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Lo que queda para contestar sin plantilla. `justo`: menos de dos horas. */
export function plazoDeRespuesta(ventanaHasta: number | null, ahora: number): { queda: string; justo: boolean } | null {
  if (!ventanaHasta || ventanaHasta <= ahora) return null;
  const ms = ventanaHasta - ahora;
  // Con horas por delante los minutos sobran.
  return { queda: ms >= 2 * HORA ? `${Math.floor(ms / HORA)} h` : duracion(ms), justo: ms < 2 * HORA };
}
