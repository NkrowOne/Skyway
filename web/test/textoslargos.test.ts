import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/*
 * Un nombre de empresa, un correo o un dominio sin espacios no puede salirse de su
 * tarjeta ni desplazar la página de lado. Esto se vio a 390 y 768 px con datos
 * largos; aquí se vigilan las causas, que se leen en el código.
 */
const SRC = join(__dirname, '../src');

function ficheros(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? ficheros(join(dir, e.name)) : /\.tsx$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}

const lineas = ficheros(SRC).flatMap((f) =>
  readFileSync(f, 'utf8')
    .split('\n')
    .map((texto, i) => ({ donde: `${relative(SRC, f)}:${i + 1}`, texto })),
);

describe('textos largos en pantallas estrechas', () => {
  it('la hoja de estilos parte las palabras que no caben', () => {
    const css = readFileSync(join(SRC, 'index.css'), 'utf8');
    const body = /\nbody \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(body).toContain('overflow-wrap: break-word;');
  });

  it('un título con el nombre de algo puede encoger (min-w-0, truncate o break-words)', () => {
    const malos = lineas
      .filter(({ texto }) => /<h1 [^>]*>\{[\w.]+\.name\}<\/h1>/.test(texto))
      .filter(({ texto }) => !/min-w-0|truncate|break-words/.test(texto))
      .map(({ donde }) => donde);
    expect(malos).toEqual([]);
  });

  it('nada pide a la vez encoger y no encoger: gana lo segundo y el texto se sale', () => {
    const malos = lineas
      .filter(({ texto }) =>
        [...texto.matchAll(/["'`]([^"'`]*)["'`]/g)].some(([, clases]) => {
          const c = clases.split(/\s+/);
          return c.includes('shrink-0') && (c.includes('min-w-0') || c.includes('break-words')) && !c.includes('max-w-full');
        }),
      )
      .map(({ donde }) => donde);
    expect(malos).toEqual([]);
  });
});
