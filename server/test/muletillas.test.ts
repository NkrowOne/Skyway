/**
 * Muletillas prohibidas en los textos que lee una persona: «se configura sola», «lo hace por ti», «y listo»…
 * (docs/ESTILO-TEXTOS.md, «Vocabulario profesional»). Los comentarios del código no cuentan.
 * La misma lista está en Nubimio, Skyway y Mailway: si cambia en uno, se cambia en los tres.
 */
import { expect, it } from 'vitest';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const RAIZ = join(__dirname, '../..');

const MULETILLAS: { patron: RegExp; alternativa: string }[] = [
  {
    // «se configura sola», «los prepara solo», «se borrarán solas». «Solo» como adverbio («se cobra
    // solo en enero») queda fuera: se exige que cierre la frase o que le siga un «cuando», «al»…
    patron:
      /(?<![\p{L}])(?:se|te|le|les|lo|la|los|las)\s+(?:ha\s+|han\s+)?[\p{L}]+\s+(?:solas?|solos|solo(?=\s*(?:[.,;:)»"'`<]|$)|\s+(?:al|cuando|tras|cada|después|y)(?![\p{L}])))(?![\p{L}])/giu,
    alternativa: '«automáticamente», «de forma automática» o el sustantivo: «Configuración automática»',
  },
  {
    patron: /[\p{L}]+(?:[aeií]r)(?:se|lo|la|los|las)\s+(?:solas?|solos|solo(?=\s*[.,;:)»"'`<]))(?![\p{L}])/giu,
    alternativa: '«automáticamente», «de forma automática»',
  },
  {
    patron: /(?<![\p{L}])(?:funcionan?|trabajan?|van?|avanzan?|arrancan?|caducan?|llegan?|desaparecen?|[\p{L}]+(?:ando|iendo|yendo))\s+(?:solas?|solos|solo(?=\s*[.,;:)»"'`<]))(?![\p{L}])/giu,
    alternativa: '«automáticamente», «sin intervención manual»',
  },
  {
    patron: /(?<![\p{L}])(?:lo|la|los|las)\s+(?:hace|hacen|hacemos|hará|haremos)\s+por\s+(?:ti|usted|ustedes|vosotros)(?![\p{L}])/giu,
    alternativa: '«el sistema gestiona el proceso», «nos encargamos de…»',
  },
  { patron: /(?<![\p{L}])y\s+(?:listo|ya\s+está)(?=\s*[.,;:!)»"'`<])/giu, alternativa: 'el número de pasos o el resultado: «Configuración en tres pasos»' },
  { patron: /(?<![\p{L}])(?:en|con)\s+un\s+(?:solo\s+)?(?:clic|plis|pispás|periquete)(?![\p{L}])/giu, alternativa: 'la acción concreta' },
  { patron: /(?<=["'`>]\s*)Ya\s+(?:lo|la|los|las)\s+he(?![\p{L}])/gu, alternativa: 'un botón con el verbo de la acción: «Cerrar», «Continuar»' },
  { patron: /(?<![\p{L}_-])gratis(?![\p{L}_-])/giu, alternativa: '«sin coste», «gratuito»' },
  { patron: /(?<![\p{L}])(?:algo\s+raro|empezar\s+de\s+cero|empiec[ea]n?\s+de\s+cero)(?![\p{L}])/giu, alternativa: 'el hecho concreto: «actividad inusual», «estado inicial»' },
  { patron: /(?<![\p{L}])sin\s+(?:mover|levantar)\s+un\s+dedo(?![\p{L}])/giu, alternativa: '«sin intervención manual»' },
  { patron: /(?<![\p{L}])a\s+mano(?![\p{L}])/giu, alternativa: '«manualmente», «manual»' },
  { patron: /(?<![\p{L}])hac(?:e|en|ía)\s+falta(?![\p{L}])/giu, alternativa: '«es necesario», «son necesarios»' },
  {
    // Solo al empezar un texto o una frase: «Lo que pidió» como título. Dentro de una frase puede ser
    // correcto y lo revisa una persona.
    patron: /(?<=["'`>«]\s*|[.:]\s+)Lo\s+que(?![\p{L}])/gu,
    alternativa: 'el sustantivo: «Petición del cliente», «Servicios incluidos», «Asuntos pendientes»',
  },
  { patron: /(?<![\p{L}])todo\s+lo\s+(?:que|necesario|pendiente|demás)(?![\p{L}])/giu, alternativa: 'el nombre concreto: «todas las funciones», «el resto»' },
  { patron: /(?<![\p{L}])qué\s+pasa(?![\p{L}])/giu, alternativa: '«qué ocurre»; en un título, «El problema»' },
  { patron: /(?<![\p{L}])cómo\s+se\s+(?:arregla|soluciona|hace|configura|instala)(?![\p{L}])/giu, alternativa: '«Cómo arreglarlo», «Cómo configurarlo»' },
  // Giros coloquiales que Eduardo ha rechazado (25-12-2026): registro de banco o de administración.
  { patron: /(?<![\p{L}])se\s+te\s+[\p{L}]+/giu, alternativa: 'sujeto y verbo directos: «Puedes solicitarlo», «Te enviamos…»' },
  { patron: /(?<![\p{L}])p[ií]d(?:e|a)(?:lo|la|los|las|nos|me|sela|selo)(?![\p{L}])/giu, alternativa: '«solicítalo», «puedes solicitarlo»' },
  { patron: /(?<![\p{L}])(?:lo|la|los|las)\s+pides(?![\p{L}])/giu, alternativa: '«lo solicitas», «puedes solicitarlo»' },
  { patron: /(?<![\p{L}])(?:pide|pedir|pides|pida|pedida|pedido(?=\s+el))\s+(?:(?:un|una|otro|otra|el|la|tu|los|las)\s+)?(?:copia|presupuesto|cambios?|ajustes|enlace|código|traslado|ayuda|revisión)(?![\p{L}])/giu, alternativa: '«solicitar»: «Solicitar una copia», «Solicitar presupuesto»' },
  { patron: /(?<![\p{L}])no\s+va\s+(?:en|incluid[oa]|dentro)(?![\p{L}])/giu, alternativa: '«no incluye», «no está incluido»' },
  { patron: /(?<![\p{L}])(?:sigue|siguen|seguirá|seguirán)\s+su\s+curso(?![\p{L}])/giu, alternativa: '«se tramitará», «continúa en tramitación»' },
  {
    // Títulos de pantallas e informes: nunca empiezan por «quién», «qué», «cuándo», «dónde», «cómo»…
    // Las preguntas completas («¿…?») no cuentan; las excepciones, en `TITULOS_ADMITIDOS`.
    patron:
      /(?:(?:A|De|Desde|Hasta|Para|Por|Con|En)\s+)?(?:Qui[eé]n(?:es)?|Qué|Cuándo|Cómo|Dónde|Cuánt[oa]s?|quién(?:es)?|qué|cuándo|cómo|dónde|cuánt[oa]s?)(?![\p{L}])(?<=(?:<(?:h[1-6]|legend|th|dt|label|summary|figcaption|caption)\b[^>]*>\s*(?:<[A-Z]\w*[^>]*\/>\s*)?|\bclass(?:Name)?="[^"]*\b(?:rotulo|eyebrow)\b[^"]*">\s*|<Partido\b[^>]*\btexto="|\b(?:titulo|title|rotulo|label|etiqueta|encabezado|heading|legend|meta)(?:=\{?|:\s*)["'`])(?:(?:A|De|Desde|Hasta|Para|Por|Con|En)\s+)?[\p{L}]+)/gu,
    alternativa: 'un sustantivo: «Persona que acepta», «Origen de las visitas», «Función de cada botón»',
  },
];

/** Frases de las plantillas de Legal, que solo cambia Legal. */
const DE_LEGAL = ['Lo que no figure en él se presupuesta aparte', 'pedir los ajustes que encajen con lo presupuestado'];

/** Títulos que sí pueden empezar así. Lista cerrada: los del aviso de privacidad y la política de cookies, que solo cambia Legal. */
const TITULOS_ADMITIDOS = ['Quién accede a los datos', 'Qué son'];

/** El texto sin comentarios, con las mismas líneas para que el número siga siendo el del fichero. */
function sinComentarios(codigo: string): string {
  const vacio = (m: string) => m.replace(/[^\n]/g, ' ');
  return codigo
    .replace(/^\s*--[^\n]*/gm, vacio) // comentarios de SQL
    .replace(/<!--[\s\S]*?-->/g, vacio)
    .replace(/(^|[\s{(,;])\/\*[\s\S]*?\*\//g, vacio)
    .replace(/(^|[\s;,{}()])\/\/[^\n]*/g, vacio);
}

function buscarMuletillas(codigo: string): { linea: number; texto: string; alternativa: string }[] {
  const limpio = sinComentarios(codigo).replace(/\/[^\n]*\/\.test\([a-z]+\)/g, (m) => ' '.repeat(m.length));
  return MULETILLAS.flatMap(({ patron, alternativa }) =>
    [...limpio.matchAll(patron)].filter((m) => ![...DE_LEGAL, ...TITULOS_ADMITIDOS].some((t) => limpio.startsWith(t, m.index))).map((m) => ({
      linea: limpio.slice(0, m.index).split('\n').length,
      texto: m[0].replace(/\s+/g, ' '),
      alternativa,
    })),
  ).sort((a, b) => a.linea - b.linea);
}

/** Imitan lo que escribe un cliente: no son textos nuestros. */
const DE_CLIENTES = ['server/src/pruebascambios.ts'];
const FICHEROS = ['server/src/**/*.ts', 'web/src/**/*.{ts,tsx}'];

it('los textos no llevan muletillas', () => {
  const hallazgos = FICHEROS.flatMap((patron) => globSync(patron, { cwd: RAIZ, exclude: DE_CLIENTES })).flatMap((fichero) =>
    buscarMuletillas(readFileSync(join(RAIZ, fichero), 'utf8')).map(
      (h) => `${fichero}:${h.linea} «${h.texto}». En su lugar: ${h.alternativa}`,
    ),
  );
  expect(hallazgos).toEqual([]);
});

it('la búsqueda distingue la muletilla del uso normal de «solo»', () => {
  const encuentra = (texto: string) => buscarMuletillas(texto).length > 0;
  for (const si of ['Se crean con un clic.', '<Button>\n  Ya la he guardado</Button>', 'Es gratis', 'Hay algo raro en la cuenta', 'Se configura sola.', 'Se renueva solo.', 'Si lo pides, te avisaremos.', "titulo: 'y se configura solo'", 'Skyway los prepara solo y avisa', 'dejarán de registrarse solas', 'el alta avanza sola.', 'no se están conciliando solas', 'Lo hacemos por ti', 'Un toque y listo.', 'ponerlo a mano', 'Cómo se arregla', "titulo: 'Lo que pidió'", '<h2>Lo que incluye</h2>', 'Hace falta un dominio', 'Ver todo lo pendiente', '<h2>Quién vuelve y quién acepta</h2>', '<h2 class="hoja">Cuándo y dónde</h2>', '<th scope="col">De dónde venían</th>', "titulo: 'Qué hace cada botón'", '<legend>\n  Cómo recibe su acceso', 'label="Quien acepta"', 'se te entrega aparte', 'Pídelo en «Ayuda»', 'Pedir una copia', 'no va en esta copia'])
    expect(encuentra(si), si).toBe(true);
  for (const no of ['Ya se ha guardado', 'Es gratuito', 'Se cobra una sola vez', 'Se cobra solo en enero', 'Se renueva solo en enero', 'Si lo solicitas, te avisaremos.', 'solo se puede usar una vez', 'Una mano tamiza harina', '// se configura sola', 'Configuración automática', 'No se ha guardado lo que había', 'por lo que no se publica', '<h2>¿Qué incluye el plan?</h2>', "pregunta: '¿Cómo se paga?'", '<h2>Origen de las visitas</h2>', '<p>Indica quién acepta y cuándo.</p>', "titulo: 'Elegir quién recibe los avisos'", '<h2>Persona que acepta</h2>'])
    expect(encuentra(no), no).toBe(false);
});
