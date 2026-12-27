/*
 * El formato de los mensajes de WhatsApp: *negrita*, _cursiva_, ~tachado~, `código`, listas
 * y citas. Devuelve trozos y nunca HTML: cada trozo lo pinta React como texto. Sin React,
 * para poder probarlo.
 */

export type Estilo = 'negrita' | 'cursiva' | 'tachado' | 'codigo';
export type Trozo = string | { estilo: Estilo; dentro: Trozo[] };
export type Bloque =
  | { clase: 'texto'; trozos: Trozo[] }
  | { clase: 'cita'; trozos: Trozo[] }
  | { clase: 'codigo'; texto: string }
  | { clase: 'lista'; puntos: { marca: string; trozos: Trozo[] }[] };

const ESTILO: Record<string, Estilo> = { '*': 'negrita', _: 'cursiva', '~': 'tachado', '`': 'codigo' };

// Como en WhatsApp: la marca va pegada a lo que marca, no cruza la línea y no parte una palabra
// («nota_2_final» se queda como está).
const MARCA = /(?<![\p{L}\p{N}])([*_~`])(?=[^\s])([^\n]*?[^\s])\1(?![\p{L}\p{N}])/u;

/** Un tope, para que un mensaje hecho a propósito no anide sin fin. */
const FONDO = 4;

export function trozosDe(texto: string, fondo = 0): Trozo[] {
  const salida: Trozo[] = [];
  let resto = texto;
  while (resto) {
    const m = fondo < FONDO ? MARCA.exec(resto) : null;
    // «**» no marca nada: se lee tal cual.
    if (!m || !m[2]!.replace(/[*_~`]/g, '')) {
      salida.push(resto);
      break;
    }
    if (m.index) salida.push(resto.slice(0, m.index));
    const estilo = ESTILO[m[1]!]!;
    salida.push({ estilo, dentro: estilo === 'codigo' ? [m[2]!] : trozosDe(m[2]!, fondo + 1) });
    resto = resto.slice(m.index + m[0].length);
  }
  return salida;
}

const PUNTO = /^\s*(?:([-*•])|(\d{1,3})\.)\s+(\S.*)$/;
const CITA = /^>\s?(.+)$/;

/** El mensaje en bloques. Las líneas en blanco se conservan dentro del texto. */
export function bloquesDe(texto: string): Bloque[] {
  const bloques: Bloque[] = [];
  // Lo que va entre ``` se enseña tal cual, con sus marcas.
  texto.split(/```([\s\S]+?)```/).forEach((parte, i) => {
    if (i % 2) return void bloques.push({ clase: 'codigo', texto: parte.replace(/^\n|\n$/g, '') });
    let lineas: string[] = [];
    const cerrar = () => {
      const t = lineas.join('\n').replace(/^\n+|\s+$/g, '');
      if (t) bloques.push({ clase: 'texto', trozos: trozosDe(t) });
      lineas = [];
    };
    for (const linea of parte.split('\n')) {
      const punto = PUNTO.exec(linea);
      const cita = punto ? null : CITA.exec(linea);
      if (!punto && !cita) {
        lineas.push(linea);
        continue;
      }
      cerrar();
      if (cita) {
        bloques.push({ clase: 'cita', trozos: trozosDe(cita[1]!) });
        continue;
      }
      const nuevo = { marca: punto![2] ? `${punto![2]}.` : '•', trozos: trozosDe(punto![3]!) };
      const ultimo = bloques.at(-1);
      if (ultimo?.clase === 'lista') ultimo.puntos.push(nuevo);
      else bloques.push({ clase: 'lista', puntos: [nuevo] });
    }
    cerrar();
  });
  return bloques;
}

const llano = (trozos: Trozo[]): string => trozos.map((t) => (typeof t === 'string' ? t : llano(t.dentro))).join('');

/** El texto sin las marcas, para una línea de resumen. */
export const sinFormato = (texto: string): string => llano(trozosDe(texto.replace(/```/g, '')));

/** Lo que acompaña al texto de un mensaje (`server/src/whatsappforma.ts`). */
export interface Tarjeta {
  imagen?: string;
  texto: string;
  botones?: string[];
}
export interface Forma {
  imagen?: string;
  titulo?: string;
  cuerpo?: string;
  pie?: string;
  botones?: string[];
  /** El rótulo del botón que abre una página: su dirección no se guarda. */
  enlace?: string;
  lista?: { boton: string; secciones: { titulo?: string; filas: { titulo: string; descripcion?: string }[] }[] };
  tarjetas?: Tarjeta[];
}

/**
 * La forma del mensaje. En los que se guardaron solo con su texto, las tarjetas se
 * reconocen por su título: un bloque aparte cuya primera línea va en negrita.
 */
export function formaDe(m: { tipo: string; texto: string; forma?: Forma | null }): Forma {
  if (m.forma) return { ...m.forma, cuerpo: m.forma.cuerpo ?? (m.forma.tarjetas ? undefined : m.texto) };
  if (m.tipo !== 'tarjetas') return { cuerpo: m.texto };
  const partes = m.texto.split('\n\n');
  const primera = partes.findIndex((p) => /^\*[^*\n]+\*\n/.test(p));
  if (primera < 0) return { cuerpo: m.texto };
  return { cuerpo: partes.slice(0, primera).join('\n\n') || undefined, tarjetas: partes.slice(primera).map((texto) => ({ texto })) };
}
