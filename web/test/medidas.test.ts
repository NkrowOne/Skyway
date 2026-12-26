// Una sola escala para lo que se rellena y lo que se pulsa (src/medidas.css), la misma que en la web de
// Nubimio y en Mailway. Falla si una pantalla pone un alto propio a una casilla o a un botón.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '../src');
const ficheros = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'));
const ALTO = /(?<![\w-])(?:[\w-]+:)*!?h-(?:7|8|9|10|11|12|\[[\d.]+(?:px|rem)\])(?![\w-])/;
/** El visor a pantalla completa lleva sus mandos más grandes a propósito. */
const EXCEPCIONES = ['components/ServiceDrawer.tsx'];

describe('medidas de casillas y botones', () => {
  it('ninguna casilla ni Button pone un alto propio', () => {
    const fallos: string[] = [];
    for (const f of ficheros.filter((x) => !EXCEPCIONES.includes(x))) {
      const codigo = readFileSync(join(SRC, f), 'utf8');
      const piezas = [...codigo.matchAll(/<Button\b(?:=>|[^>])*>/g), ...codigo.matchAll(/(["'`])input(?= |\1)[^"'`]*\1/g)];
      for (const [pieza] of piezas) {
        const alto = pieza.match(ALTO);
        if (alto) fallos.push(`${f}: ${alto[0]} en ${pieza.slice(0, 80)}`);
      }
    }
    expect(ficheros.length).toBeGreaterThan(80);
    expect(fallos).toEqual([]);
  });

  it('las medidas son las de la web de Nubimio y las de Mailway', () => {
    const [dedo, raton] = readFileSync(join(SRC, 'medidas.css'), 'utf8').split('@media');
    for (const m of ['--tactil: 2.75rem;', '--letra-campo: 1rem;', '--relleno-campo: 0.875rem;', '--radio-campo: 0.625rem;', '--radio-ficha: 0.75rem;', 'font-size: clamp(100%, 55% + 0.375vw, 115%);', '--alto-fila: 3rem;']) expect(dedo).toContain(m);
    for (const m of ['--tactil: 2.5rem;', '--letra-campo: 0.9375rem;', '--alto-mini: 2rem;']) expect(raton).toContain(m);
  });

  it('todo mide en rem: una clase en píxeles no crecería con la pantalla', () => {
    const PX = /(?<![\w-])(?:text|leading|h|w|min-h|min-w|max-h|max-w|p|px|py|pl|pr|pt|pb|m|mx|my|ml|mr|mt|mb|gap|gap-x|gap-y|size|grid-cols|top|left|right|bottom)-\[[^\]]*(?<![\d.])(?:[4-9]|\d{2,})(?:\.\d+)?px[^\]]*\]/g;
    const fallos = ficheros.flatMap((f) => (readFileSync(join(SRC, f), 'utf8').match(PX) ?? []).map((c) => `${f}: ${c}`));
    expect(fallos).toEqual([]);
  });
});
