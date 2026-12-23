import { agruparPorCategoria, enSuServicio } from '../lanzamiento';
import { Product } from '../types';

/**
 * Las opciones de un desplegable del catálogo, por tipo y por servicio: con más
 * de treinta productos en una sola lista alfabética, el pago único de un
 * servicio y su cuota no se encontraban.
 */
export function OpcionesDeCatalogo({ productos }: { productos: Product[] }) {
  return (
    <>
      {agruparPorCategoria(productos).map((g) => (
        <optgroup key={g.cat} label={g.label}>
          {g.servicios.flatMap((s) =>
            s.items.map((p) => {
              const { nombre, precio } = enSuServicio(p, s);
              return (
                <option key={p.id} value={p.id}>
                  {nombre} · {precio}
                </option>
              );
            }),
          )}
        </optgroup>
      ))}
    </>
  );
}
