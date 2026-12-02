#!/usr/bin/env node
/**
 * Detector de muletillas de IA en los textos de Skyway (interfaz, mensajes del
 * servidor y documentación). Lee los archivos que se le pasan (o carpetas) y
 * enseña cada sospecha con su archivo, línea y regla. No cambia nada.
 *
 * Solo mira texto que ve una persona: cadenas y texto JSX en .ts/.tsx, y las
 * líneas de prosa en .md (fuera de bloques de código). Se salta comentarios,
 * importaciones y clases de Tailwind. Es un filtro grueso: cada aviso se revisa
 * a mano con la skill (SKILL.md), que dice cuándo NO cambiar algo.
 *
 * Uso: node .claude/skills/anti-muletillas/muletillas.mjs web/src server/src docs [--json] [--solo-fuertes]
 *      node .claude/skills/anti-muletillas/muletillas.mjs server/src --volcar   (todos los textos, para leerlos)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

/** Reglas: [id, gravedad, expresión, explicación corta]. Fuerte = basta una aparición. */
const REGLAS = [
  ['y-por-que', 'fuerte', /\by (por qué|cómo|para qué)\s*[»"'`]?\s*$|\by por qué\b(?=[^a-záéíóúñ]*$)/i, 'Título «X y por qué / y cómo»: di qué hay, sin anunciarlo.'],
  ['no-es-x-es-y', 'fuerte', /\bno (es|son|era|se trata de) [^.;:!?]{1,60}[,;:] (sino|es|son|se trata de)\b|\bno solo\b[^.]{1,80}\bsino\b|\bno se trata de\b/i, 'Contraste «no es X, es Y»: afirma Y directamente.'],
  ['sin-cola', 'fuerte', /\bsin (complicaciones|sorpresas|fricción|fricciones|esfuerzo|líos|dolores de cabeza|preocupaciones|letra pequeña|trucos)\b/i, 'Cola «sin complicaciones / sin sorpresas»: es venta, no información.'],
  ['arranque', 'fuerte', /(^|[«"'`>]\s*)(vamos a ver|veamos|aquí tienes|te cuento|esto es lo que|lo que necesitas saber|la buena noticia|spoiler|dicho esto|dicho de otro modo|en pocas palabras)\b/i, 'Arranque escenificado: empieza por el dato.'],
  ['frase-profunda', 'fuerte', /\b(la clave (está|es)|lo que (de verdad|realmente) importa|lo importante es|en el fondo|al final del día|en esencia|en definitiva|en resumidas cuentas)\b/i, 'Frase que suena profunda y no añade nada.'],
  ['cierre', 'fuerte', /\b(así de (fácil|sencillo|simple)|y listo|eso es todo|ni más ni menos)\b/i, 'Cierre efectista: termina en el último dato.'],
  ['residuo-chat', 'fuerte', /\b(espero que (te|le) (sirva|ayude)|¿quieres que|¡claro|por supuesto[,!]|buena pregunta)\b/i, 'Residuo de chat.'],
  ['raya', 'media', /\s[—–]\s|[a-záéíóúñ)][—–][a-záéíóúñ(]/i, 'Raya como conector: coma, dos puntos, punto o paréntesis.'],
  ['exclamacion', 'media', /¡/, 'Exclamación: la guía de estilo no las admite.'],
  ['titulo-lo-que', 'fuerte', /^\s*(lo que|qué) [^.:]{2,50} y (por qué|cómo)\b/i, 'Título «Lo que… y por qué»: nombra lo que hay.'],
  ['dos-puntos-escena', 'media', /(^|[.>«"'`]\s*)(el motivo|la razón|el resultado|la respuesta|la idea|el truco|la diferencia|el problema|en corto|en resumen|resumen|traducción|moraleja|conclusión): /i, 'Dos puntos escenificados («El motivo: …»): di la frase entera.'],
  ['coloquial', 'media', /\b(de verdad|a secas|sin más|y ya\b|de golpe|a pelo|a ojo|vaya\b|ojo[,:]|justo (lo|el|la|los|las|cuando|donde|al|antes|después|ahí|eso)\b)|(^\s*|[.¿»]\s+)total,/i, 'Muletilla coloquial que la guía de estilo ya prohíbe.'],
  ['cuenta-el-cambio', 'media', /\b(antes|hasta ahora)\b[^.]{0,80}\b(ahora|ya no)\b/i, 'Cuenta un cambio en vez de describir lo que hay (solo vale en notas de versión).'],
  ['palabra-ia', 'debil', /\b(crucial(es)?|fundamentales?|potentes?|robust[oa]s?|fluid[oa]s?|intuitiv[oa]s?|sin fisuras|de un vistazo|en un (solo )?clic|ecosistema|panorama|aprovech\w*|potenci(a|ar|ando)\b|garantiz\w*|brind\w*|holístic\w*|desbloque\w*|todo en uno|poderos[oa]s?|impecables?|meticulos\w*|sin esfuerzo|al instante|experiencia (fluida|única|de usuario)|honest[oa]s?|transparente(mente)?|de forma (fácil|sencilla|clara) y)\b/i, 'Palabra de IA: usa la normal o el dato concreto.'],
];

const GRAVEDAD = { fuerte: 0, media: 1, debil: 2 };

function* archivos(ruta) {
  const st = statSync(ruta);
  if (st.isFile()) {
    yield ruta;
    return;
  }
  for (const nombre of readdirSync(ruta)) {
    if (nombre === 'node_modules' || nombre === 'dist' || nombre.startsWith('.')) continue;
    yield* archivos(join(ruta, nombre));
  }
}

/** Trozos de texto visible de una línea de código. */
function textosDeCodigo(linea) {
  const t = linea.trim();
  if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('import ')) return [];
  const trozos = [];
  for (const m of linea.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
    const s = m[1] ?? m[2] ?? m[3] ?? '';
    // Fuera: clases de Tailwind, rutas, claves y cadenas sin una palabra con espacio.
    if (!/[a-záéíóúñ]{2,} [a-záéíóúñ]/i.test(s)) continue;
    if (/^[\w\-:/[\]().%&>!*#@,]+( [\w\-:/[\]().%&>!*#@,]+)*$/.test(s) && !/[áéíóúñ¿¡]/.test(s) && /(-|:|\[)/.test(s)) continue;
    trozos.push(s);
  }
  for (const m of linea.matchAll(/>([^<>{}]*[a-záéíóúñ]{2,}[^<>{}]*)</gi)) trozos.push(m[1]);
  // Texto JSX que ocupa la línea entera (frases partidas en varias líneas).
  if (/^[A-ZÁÉÍÓÚÑ¿¡«a-záéíóúñ][^=;{}()<>]*$/.test(t) && t.includes(' ') && !/^(return|const|let|if|else|export|case|default)\b/.test(t)) {
    trozos.push(t);
  }
  return trozos;
}

function revisar(ruta) {
  const ext = extname(ruta);
  if (!['.ts', '.tsx', '.md'].includes(ext)) return [];
  const lineas = readFileSync(ruta, 'utf8').split('\n');
  const avisos = [];
  let enBloque = false;
  let enComentario = false;
  lineas.forEach((original, i) => {
    let linea = original;
    let trozos;
    if (ext !== '.md') {
      // Un comentario de bloque que ocupa varias líneas no es texto visible.
      if (enComentario) {
        if (linea.includes('*/')) enComentario = false;
        return;
      }
      const abre = linea.lastIndexOf('/*');
      if (abre >= 0 && linea.indexOf('*/', abre) < 0) {
        enComentario = true;
        linea = linea.slice(0, abre);
      }
    }
    if (ext === '.md') {
      if (linea.trim().startsWith('```')) {
        enBloque = !enBloque;
        return;
      }
      if (enBloque) return;
      // Fuera el código en línea: `...`.
      trozos = [linea.replace(/`[^`]*`/g, '')];
    } else {
      trozos = textosDeCodigo(linea);
    }
    for (const texto of trozos) {
      for (const [id, gravedad, re, consejo] of REGLAS) {
        if (re.test(texto)) avisos.push({ archivo: ruta, linea: i + 1, regla: id, gravedad, texto: texto.trim().slice(0, 160), consejo });
      }
    }
  });
  return avisos;
}

const args = process.argv.slice(2);
// --volcar: lista TODOS los textos visibles (archivo:línea y texto), para leerlos
// uno a uno; las triadas y los cierres no los ve ninguna expresión regular.
if (args.includes('--volcar')) {
  for (const r of args.filter((a) => !a.startsWith('--'))) {
    for (const f of archivos(r)) {
      if (!['.ts', '.tsx'].includes(extname(f))) continue;
      readFileSync(f, 'utf8').split('\n').forEach((linea, i) => {
        for (const t of textosDeCodigo(linea)) console.log(`${f}:${i + 1}\t${t.trim()}`);
      });
    }
  }
  process.exit(0);
}
const json = args.includes('--json');
const soloFuertes = args.includes('--solo-fuertes');
const rutas = args.filter((a) => !a.startsWith('--'));
if (rutas.length === 0) {
  console.error('Uso: node muletillas.mjs <archivo|carpeta>... [--json] [--solo-fuertes]');
  process.exit(2);
}
let avisos = rutas.flatMap((r) => [...archivos(r)].flatMap(revisar));
if (soloFuertes) avisos = avisos.filter((a) => a.gravedad === 'fuerte');
avisos.sort((a, b) => GRAVEDAD[a.gravedad] - GRAVEDAD[b.gravedad] || a.archivo.localeCompare(b.archivo) || a.linea - b.linea);
if (json) {
  console.log(JSON.stringify(avisos, null, 2));
} else {
  for (const a of avisos) console.log(`${a.archivo}:${a.linea}  [${a.gravedad}] ${a.regla}  «${a.texto}»`);
  const porRegla = {};
  for (const a of avisos) porRegla[a.regla] = (porRegla[a.regla] ?? 0) + 1;
  console.log(`\n${avisos.length} avisos: ${Object.entries(porRegla).map(([k, v]) => `${k} ${v}`).join(', ') || 'ninguno'}`);
}
process.exit(avisos.some((a) => a.gravedad === 'fuerte') ? 1 : 0);
