/**
 * Un aviso lleva a su casilla, no a la página donde hay que buscarla: cada enlace del panel con
 * ancla (`/settings#correo`) que escriben el servidor o la web tiene que tener su sección. Sin
 * ella el navegador abre la página por arriba y no da ningún error.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PESTANAS_AJUSTES, PESTANAS_AREA_CLIENTES } from '../src/components/ajustes/pestanas';
import { destinoAncla, SECCIONES_AJUSTES, SECCIONES_IA } from '../src/components/contabilidad/contabilidad';

const RAIZ = resolve(__dirname, '../..');

const codigo = (carpeta: string, ficheros = /\.tsx?$/): string =>
  readdirSync(join(RAIZ, carpeta), { recursive: true, encoding: 'utf8' })
    .filter((f) => ficheros.test(f))
    .map((f) => readFileSync(join(RAIZ, carpeta, f), 'utf8'))
    .join('\n');

const pantallas = codigo('web/src', /\.tsx$/);
const enlaces = [...new Set([...`${codigo('server/src')}\n${codigo('web/src')}`.matchAll(/['"`](\/[a-z-]+(?:\?[^'"`#\s]*)?#[a-z][a-z-]*)['"`]/g)].map((x) => x[1]))].sort();
const rutas = new Set([...pantallas.matchAll(/<Route path="([^"]+)"/g)].map((x) => x[1]));
const ids = new Set([...pantallas.matchAll(/\bid(?:="|: ')([a-z][a-z-]*)["']/g)].map((x) => x[1]));

describe('enlaces del panel con ancla', () => {
  it('los encuentra en el servidor y en la web', () => {
    expect(enlaces.length).toBeGreaterThan(20);
    expect(enlaces).toContain('/accounting?tab=ia#ia-interna');
  });

  it.each(enlaces)('%s tiene su sección', (enlace) => {
    const [ruta, ancla] = [enlace.split(/[?#]/)[0], enlace.split('#')[1]];
    expect(rutas).toContain(ruta);
    // En «Ajustes» y «Área de clientes», además, en una pestaña: sin ella abriría la primera.
    const pestanas = { '/settings': PESTANAS_AJUSTES, '/client-area': PESTANAS_AREA_CLIENTES }[ruta];
    if (pestanas) expect(pestanas.flatMap((p) => p.secciones)).toContain(ancla);
    if (ruta !== '/accounting') return void expect(ids).toContain(ancla);
    // En Contabilidad, la sección tiene además que estar en la pestaña que dice el enlace.
    const { tab, id } = destinoAncla(`#${ancla}`) ?? { tab: null, id: null };
    expect([...SECCIONES_AJUSTES, ...SECCIONES_IA].map((s) => s.id)).toContain(id);
    expect(ids).toContain(id);
    const pestana = new URL(enlace, 'http://x').searchParams.get('tab');
    if (pestana) expect(pestana).toBe(tab);
  });
});

describe('nombre de cada conexión', () => {
  const fuente = readFileSync(join(RAIZ, 'server/src/conexiones.ts'), 'utf8');
  const fichas = [...fuente.matchAll(/nombre: '([^']+)',[^{}]*?enlace: '(\/(?:settings|client-area)#[^']+)'/g)].map((x) => ({ nombre: x[1], enlace: x[2] }));
  const buzones = [...fuente.matchAll(/(?:captacion|soporte): \['([^']+)'/g)].map((x) => ({ nombre: x[1], enlace: '/client-area#buzones' }));

  it('los encuentra', () => {
    expect(fichas.length).toBeGreaterThan(8);
    expect(buzones).toHaveLength(2);
  });

  // Quien pulsa «Cloudflare (compra de dominios)» tiene que leer ese mismo nombre donde aterriza.
  it.each([...fichas, ...buzones])('«$nombre» es también el título de su ajuste', ({ nombre }) => {
    expect([`title="${nombre}"`, `titulo="${nombre}"`, `titulo: '${nombre}'`, `>${nombre}</h2>`].some((t) => pantallas.includes(t)), nombre).toBe(true);
  });
});

/** «Revísalo en Ajustes → Canal de avisos» tiene que nombrar algo que se lea al llegar. */
describe('nombre de cada cosa', () => {
  // La API y el código dicen `workspace` y `connector`; quien usa el panel lee «cuenta» y «cuenta de GitHub».
  it('los mensajes no enseñan el nombre interno', () => {
    const lineas = `${codigo('server/src')}\n${codigo('web/src')}`
      .split('\n')
      .filter((l) => !/^\s*(?:\/\/|\/?\*|--)/.test(l))
      .map((l) => l.replace(/\s(?:\/\/|--) .*$/, ''));
    const internos = lineas.filter((l) => /\b(?:el|del|un|este|esos|los|al|tu|su) (?:workspaces?|conector(?:es)?)\b|\b(?:workspace|conector(?:es)?) (?:no|de|desconocido)\b/i.test(l));
    // npm también tiene «workspaces», y los registros guardados antes dicen «conector de GitHub».
    expect(internos.filter((l) => !/package\.json|'conector de GitHub'/.test(l)).map((l) => l.trim())).toEqual([]);
  });
});

describe('menciones de un ajuste en los mensajes', () => {
  const leer = (f: string): string => readFileSync(join(RAIZ, f), 'utf8');
  const nombres = (fuente: string): string[] =>
    [...fuente.matchAll(/\b(?:title|titulo|label)="([^"]+)"|\btitulo: '([^']+)'|>\s*([^<>{}]+?)\s*<\/h[23]>/g)].map((x) => x[1] ?? x[2] ?? x[3]);
  const DESTINOS = {
    Ajustes: [...PESTANAS_AJUSTES.map((p) => p.label), ...nombres(leer('web/src/pages/Settings.tsx') + codigo('web/src/components/ajustes'))],
    'Ajustes del servicio': nombres(leer('web/src/components/tabs/ServiceSettingsTab.tsx')),
    'Contabilidad → Ajustes': SECCIONES_AJUSTES.map((s) => s.label),
    'Contabilidad → IA': SECCIONES_IA.map((s) => s.label),
    'Área de clientes': [...PESTANAS_AREA_CLIENTES.map((p) => p.label), ...nombres(leer('web/src/pages/AreaClientes.tsx') + codigo('web/src/components/cuenta') + codigo('web/src/components/negocio'))],
  };
  const fuente = `${codigo('server/src')}\n${codigo('web/src')}\n${leer('scripts/skyway')}`;
  const menciones = [
    ...fuente.matchAll(/((?:Contabilidad → )?Ajustes(?: del servicio)?|Contabilidad → IA|Área de clientes)(?:\*\*|»)? →[\s*]+«?([A-ZÁÉÍÓÚ][^\n]{2,60})/g),
  ]
    .map((x) => ({ donde: x[1] as keyof typeof DESTINOS, que: x[2] }))
    // En los paneles de Qonto y de Discord, que también tienen unos «Ajustes».
    .filter(({ que }) => !que.startsWith('Integraciones'));

  it('las encuentra', () => {
    expect(menciones.length).toBeGreaterThan(80);
    for (const d of Object.keys(DESTINOS)) expect(menciones.map((m) => m.donde)).toContain(d);
  });

  it('cada una nombra una pestaña, una sección o un campo que existe', () => {
    // «Cloudflare (DNS automático)» se cita también sin lo que va entre paréntesis.
    const existe = (donde: keyof typeof DESTINOS, que: string) => DESTINOS[donde].some((n) => que.startsWith(n.split(' (')[0]));
    expect(menciones.filter(({ donde, que }) => !existe(donde, que)).map(({ donde, que }) => `${donde} → ${que}`)).toEqual([]);
  });
});
