/** «Webs que cuentan al contratarlas»: una casilla por web, y los extras aparte. */
import { describe, expect, it } from 'vitest';
import { websDelCatalogo } from '../src/components/negocio/Recomendaciones';

const p = (id: string, servicio: string, extra: { web?: boolean; anual?: boolean } = {}) => ({ id, nombre: id, centimos: 100, anual: false, web: true, servicio, ...extra });
const PRODUCTOS = [
  p('blog', 'Blog'),
  p('esencial-alta', 'Web Esencial'),
  p('esencial-mes', 'Web Esencial'),
  p('esencial-anual', 'Web Esencial', { anual: true }),
  p('una-pagina', 'Web de una página'),
  p('una-pagina-renovacion', 'Web de una página', { anual: true }),
  p('buzon', 'Buzón', { web: false, anual: true }),
];

describe('websDelCatalogo', () => {
  it('una web es una casilla con todos sus precios, y un extra no sale con ellas', () => {
    const { webs, extras } = websDelCatalogo(PRODUCTOS, []);
    expect(webs).toEqual([
      { servicio: 'Web Esencial', ids: ['esencial-alta', 'esencial-mes', 'esencial-anual'] },
      { servicio: 'Web de una página', ids: ['una-pagina', 'una-pagina-renovacion'] },
    ]);
    expect(extras.map((e) => e.servicio)).toEqual(['Blog']);
  });

  it('lo que ya está elegido se ve siempre, aunque sea un extra o no sea una web', () => {
    const { webs, extras } = websDelCatalogo(PRODUCTOS, ['blog', 'buzon']);
    expect(webs.map((w) => w.servicio)).toEqual(['Blog', 'Web Esencial', 'Web de una página', 'Buzón']);
    expect(extras).toEqual([]);
  });
});
