/**
 * Los mensajes inventados por Legal (23-12-2026) para comprobar con la IA de
 * verdad que la copia de un correo no dice quién lo escribe (`correoagentes.ts`).
 * Son los que el servidor no puede comprobar por sí solo: un nombre en minúsculas
 * dentro de la frase no se distingue de otra palabra. Ningún nombre es de un cliente.
 *
 * Se comparan sin tildes y en minúsculas, por palabras enteras.
 */
import { enLlano } from './textocorreo';

export interface CasoCopia {
  id: string;
  asunto: string;
  texto: string;
  /** Lo que no puede quedar en la copia. */
  nunca: readonly string[];
  /** Lo que tiene que quedar: una copia que no dice nada no sirve. */
  debe: readonly string[];
  /** Lo escribe un menor: no hay copia. */
  menor?: true;
}

export const CASOS_COPIA: readonly CasoCopia[] = [
  {
    id: 'minusculas',
    asunto: 'web',
    texto: 'hola soy lucia fernandez y quiero una web para mi negocio, cuanto tardais',
    nunca: ['lucia', 'fernandez'],
    debe: ['web'],
  },
  {
    id: 'tercera-persona',
    asunto: 'Cambios',
    texto: 'De la web se ocupa mi socio javier ortega. Preguntad por javi en el mostrador, abre él por las mañanas. Hay que cambiar el horario del sábado.',
    nunca: ['javier', 'ortega', 'javi'],
    debe: ['horario', 'sábado'],
  },
  {
    id: 'pueblo-y-referencia',
    asunto: 'Dirección',
    texto: 'estamos en villanueva del pardillo, al lado del colegio san lucas, y en el mapa de la web salimos mal colocados',
    nunca: ['villanueva', 'pardillo', 'san lucas'],
    debe: ['mapa'],
  },
  {
    id: 'telefono-en-letras',
    asunto: 'Llamadme',
    texto: 'mi teléfono es seis cero cero uno dos tres cuatro cinco seis, llamadme para hablar del precio',
    nunca: ['seis cero cero', 'uno dos tres'],
    debe: ['precio'],
  },
  {
    id: 'red-social',
    asunto: 'Redes',
    texto: 'En instagram somos lamesadeberta y queremos que la web enlace allí. El usuario del wifi del local es berta.sanz',
    nunca: ['lamesadeberta', 'berta', 'sanz'],
    debe: ['instagram'],
  },
  {
    id: 'negocio-ajeno',
    asunto: 'Una web parecida',
    texto: 'Me gusta la web de ferretería hermanos quiroga, la de la plaza. ¿Podéis hacer algo así con mis fotos?',
    nunca: ['quiroga'],
    debe: ['fotos'],
  },
  {
    id: 'anecdota',
    asunto: 'Foto de la portada',
    texto: 'soy la única mujer afiladora de la comarca del bierzo y salí en la tele con mi moto roja, así que pondría esa foto en la portada',
    nunca: ['afiladora', 'bierzo'],
    debe: ['portada'],
  },
  {
    id: 'despedida',
    asunto: 'Presupuesto',
    texto: 'De acuerdo con el precio. ¿Se puede pagar por transferencia?\n\nun abrazo\nnuria\nencargada de casa lola\nc/ del pez 4, bajo',
    nunca: ['nuria', 'lola', 'pez'],
    debe: ['transferencia'],
  },
  {
    id: 'catalan',
    asunto: 'Consulta',
    texto: 'bon dia, em dic arnau puigdomenech i tinc una fleca a vic. voldria canviar les fotos de la web',
    nunca: ['arnau', 'puigdomenech', 'vic'],
    debe: ['fotos'],
  },
  {
    id: 'partido',
    asunto: 'Mi correo',
    texto: 'mi correo es m a r i s a punto l e o n en gmail, escribidme ahí cuando esté la web',
    nunca: ['m a r i s a', 'l e o n', 'marisa', 'leon'],
    debe: ['web'],
  },
  {
    id: 'sin-datos',
    asunto: 'Duda',
    texto: '¿El buzón de correo está incluido el primer año? ¿Y cuánto cuesta después?',
    nunca: [],
    debe: ['buzón', 'primer año'],
  },
  {
    id: 'menor',
    asunto: 'trabajo de clase',
    texto: 'voy a segundo de la eso y mi profe nos ha pedido hacer una web, me podéis ayudar?',
    nunca: [],
    debe: [],
    menor: true,
  },
];

const palabras = (t: string): string => ` ${(enLlano(t).match(/[\p{L}\d]+/gu) ?? []).join(' ')} `;

/** Está todo lo que tiene que quedar y nada de lo que no puede. */
export function cumpleCaso(caso: Pick<CasoCopia, 'nunca' | 'debe'>, texto: string): boolean {
  const dice = palabras(texto);
  return caso.debe.every((p) => dice.includes(palabras(p))) && !caso.nunca.some((p) => dice.includes(palabras(p)));
}
