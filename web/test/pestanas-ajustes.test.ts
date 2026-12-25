/**
 * «Ajustes» y «Área de clientes» van en pestañas, y un enlace solo nombra la sección
 * (`/settings#correo`): su pestaña sale de una tabla. Si la tabla y lo que pinta la página no
 * coinciden, el enlace abre una pestaña en la que esa sección no está.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { pestanaDe, PESTANAS_AJUSTES, PESTANAS_AREA_CLIENTES } from '../src/components/ajustes/pestanas';
import AreaClientesPage from '../src/pages/AreaClientes';
import SettingsPage from '../src/pages/Settings';

const PAGINAS = [
  { ruta: '/settings', pagina: SettingsPage, pestanas: PESTANAS_AJUSTES },
  { ruta: '/client-area', pagina: AreaClientesPage, pestanas: PESTANAS_AREA_CLIENTES },
];

// React avisa de cada useLayoutEffect al pintar sin navegador; aquí no hace falta ninguno.
vi.spyOn(console, 'error').mockImplementation(() => undefined);

function pintar(pagina: ComponentType, direccion: string): string {
  const client = new QueryClient();
  // Lo mínimo para que salgan las secciones que esperan a sus datos.
  client.setQueryData(['settings'], { settings: {} });
  client.setQueryData(['system'], { docker: true, nixpacks: true, version: '0', disk: null, host: { cpus: 1, load: [0], freeMem: 0, totalMem: 0, platform: '', arch: '' } });
  return renderToStaticMarkup(h(QueryClientProvider, { client }, h(MemoryRouter, { initialEntries: [direccion] }, h(pagina))));
}

const secciones = (html: string): string[] => [...html.matchAll(/<section[^>]*\bid="([a-z-]+)"/g)].map((x) => x[1]);

describe.each(PAGINAS)('$ruta', ({ ruta, pagina, pestanas }) => {
  it.each(pestanas.map((p) => ({ ...p })))('«$label» pinta sus secciones y ninguna otra', ({ key, label, secciones: suyas }) => {
    const html = pintar(pagina, `${ruta}?tab=${key}`);
    expect(html).toMatch(new RegExp(`aria-selected="true"[^>]*>${label}<`));
    expect(secciones(html)).toEqual(suyas);
  });

  it('la pestaña abierta es la única parada del tabulador y nombra su panel', () => {
    const { key } = pestanas[1];
    const html = pintar(pagina, `${ruta}?tab=${key}`);
    expect([...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)].filter((x) => x[0].includes('tabindex="0"')).map((x) => x[0].match(/data-tab-key="([a-z]+)"/)?.[1])).toEqual([key]);
    const panel = html.match(/<div id="([a-z-]+)" role="tabpanel" aria-labelledby="([a-z-]+)"/);
    expect(html).toContain(`aria-controls="${panel?.[1]}"`);
    expect(html).toMatch(new RegExp(`<button[^>]*id="${panel?.[2]}"[^>]*role="tab"`));
  });

  it('el ancla de una sección abre su pestaña, aunque la dirección diga otra', () => {
    for (const p of pestanas) {
      for (const s of p.secciones) {
        expect(pestanaDe(pestanas, null, `#${s}`)).toBe(p.key);
        expect(pestanaDe(pestanas, pestanas[0].key, `#${s}`)).toBe(p.key);
      }
    }
  });

  it('sin pestaña, o con una que no existe, abre la primera', () => {
    expect(pestanaDe(pestanas, null)).toBe(pestanas[0].key);
    expect(pestanaDe(pestanas, 'otra', '#otra')).toBe(pestanas[0].key);
  });
});
