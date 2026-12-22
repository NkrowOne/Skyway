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
  { patron: /(?<![\p{L}])en\s+un\s+(?:clic|plis|pispás|periquete)(?![\p{L}])/giu, alternativa: 'la acción concreta' },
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
];

/** Frases de las plantillas de Legal, que solo cambia Legal. */
const DE_LEGAL = ['Lo que no figure en él se presupuesta aparte'];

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
  const limpio = sinComentarios(codigo);
  return MULETILLAS.flatMap(({ patron, alternativa }) =>
    [...limpio.matchAll(patron)].filter((m) => !DE_LEGAL.some((t) => limpio.startsWith(t, m.index))).map((m) => ({
      linea: limpio.slice(0, m.index).split('\n').length,
      texto: m[0].replace(/\s+/g, ' '),
      alternativa,
    })),
  ).sort((a, b) => a.linea - b.linea);
}

const FICHEROS = ['server/src/**/*.ts', 'web/src/**/*.{ts,tsx}'];

it('los textos no llevan muletillas', () => {
  const hallazgos = FICHEROS.flatMap((patron) => globSync(patron, { cwd: RAIZ })).flatMap((fichero) =>
    buscarMuletillas(readFileSync(join(RAIZ, fichero), 'utf8')).map(
      (h) => `${fichero}:${h.linea} «${h.texto}». En su lugar: ${h.alternativa}`,
    ),
  );
  expect(hallazgos).toEqual([]);
});

it('la búsqueda distingue la muletilla del uso normal de «solo»', () => {
  const encuentra = (texto: string) => buscarMuletillas(texto).length > 0;
  for (const si of ['Se configura sola.', "titulo: 'y se configura solo'", 'Skyway los prepara solo y avisa', 'dejarán de registrarse solas', 'el alta avanza sola.', 'no se están conciliando solas', 'Lo hacemos por ti', 'Un toque y listo.', 'ponerlo a mano', 'Cómo se arregla', "titulo: 'Lo que pidió'", '<h2>Lo que incluye</h2>', 'Hace falta un dominio', 'Ver todo lo pendiente'])
    expect(encuentra(si), si).toBe(true);
  for (const no of ['Se cobra una sola vez', 'Se cobra solo en enero', 'solo se puede usar una vez', 'Una mano tamiza harina', '// se configura sola', 'Configuración automática', 'No se ha guardado lo que había', 'por lo que no se publica'])
    expect(encuentra(no), no).toBe(false);
});
