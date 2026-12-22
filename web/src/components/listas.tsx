import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowDown, ArrowUp, ArrowUpDown, ListFilter, MoreHorizontal, Search } from 'lucide-react';
import { useDesborde } from '../hooks';
import { Columna, Orden, alPulsar, leerOrden, opcionActual, opcionesDeOrden, sentidoDe, textoDeOrden } from '../orden';
import { cx } from '../utils';
import { Button, Menu, MenuItem } from './ui';

/*
 * Las piezas de cualquier lista: la barra (filtros, búsqueda y orden), la
 * cabecera que ordena y las acciones secundarias de la página. El filtro, la
 * búsqueda y el orden viven en la dirección, así una vista se puede enlazar.
 */

/** Barra de una lista: los filtros a la izquierda; la búsqueda y el orden, a la derecha. En el móvil, en dos líneas. */
export function BarraLista({ filtros, children, className }: { filtros?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={cx('flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between lg:gap-4', className)}>
      {filtros}
      <div className="flex min-w-0 gap-2 lg:min-w-fit lg:flex-1 lg:justify-end">{children}</div>
    </div>
  );
}

/** Los filtros en una línea. Si no caben, se deslizan y el borde se desvanece para indicar que hay más. */
export function FilaFiltros({ etiqueta, children, className }: { etiqueta: string; children: React.ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const mascara = useDesborde(ref, '[aria-pressed="true"]');
  return (
    // El relleno vertical deja sitio al anillo de foco, que el desplazamiento recortaría.
    <div ref={ref} role="group" aria-label={etiqueta} style={mascara} className={cx('relative -mx-1 -my-1 flex min-w-0 gap-1 overflow-x-auto px-1 py-1 [scrollbar-width:none]', className)}>
      {children}
    </div>
  );
}

export function Buscador({
  valor,
  onChange,
  etiqueta,
  marcador,
  className,
}: {
  valor: string;
  onChange: (texto: string) => void;
  /** Para lectores de pantalla: qué se busca («Buscar facturas»). */
  etiqueta: string;
  /** Por qué datos se busca («Número, cliente o NIF»). */
  marcador: string;
  className?: string;
}) {
  return (
    <label className={cx('relative block min-w-0 flex-1 lg:min-w-52 lg:max-w-72', className)}>
      <span className="sr-only">{etiqueta}</span>
      <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" aria-hidden />
      <input className="input text-ellipsis pl-8 max-sm:h-10" type="search" value={valor} onChange={(e) => onChange(e.target.value)} placeholder={marcador} />
    </label>
  );
}

/** El desplegable del sistema. En el móvil es un botón estrecho que lo abre y deja el sitio a la búsqueda. */
function Desplegable({
  etiqueta,
  boton,
  icono,
  valor,
  opciones,
  onChange,
  className,
}: {
  etiqueta: string;
  /** Lo que dice el botón del móvil. */
  boton: string;
  icono: React.ReactNode;
  valor: string;
  opciones: readonly { valor: string; texto: string }[];
  onChange: (valor: string) => void;
  className?: string;
}) {
  return (
    // El recorte evita que el texto del desplegable, invisible en el móvil, ensanche la página en Safari.
    <label className={cx('relative inline-flex shrink-0 items-center rounded-lg max-sm:overflow-hidden max-sm:focus-within:outline max-sm:focus-within:outline-2 max-sm:focus-within:outline-cursor', className)}>
      <span className="sr-only">{etiqueta}</span>
      <span aria-hidden className="pointer-events-none flex h-10 items-center gap-1.5 rounded-lg border border-line bg-surface2 px-3 text-sm font-medium text-txt sm:hidden">
        <span className="shrink-0">{icono}</span>
        <span className="max-w-[104px] truncate">{boton}</span>
      </span>
      <select
        className="input max-sm:absolute max-sm:inset-0 max-sm:h-full max-sm:cursor-pointer max-sm:opacity-0"
        value={valor}
        onChange={(e) => onChange(e.target.value)}
      >
        {opciones.map((o) => (
          <option key={o.valor} value={o.valor}>
            {o.texto}
          </option>
        ))}
      </select>
    </label>
  );
}

/** «Ordenar por». Con `conCabecera`, solo sale donde no hay columnas que pulsar. */
export function SelectorOrden<T>({ orden, onChange, conCabecera }: { orden: Orden<T>; onChange: (valor: string) => void; conCabecera?: boolean }) {
  // En el móvil, el botón dice el orden puesto cuando no es el inicial.
  const columna = orden.valor ? orden.columnas.find((c) => c.clave === orden.clave) : undefined;
  const Icono = !columna ? ArrowUpDown : sentidoDe(orden, orden.clave) === 'desc' ? ArrowDown : ArrowUp;
  return (
    <Desplegable
      etiqueta="Ordenar por"
      boton={columna?.texto ?? 'Ordenar'}
      icono={<Icono size={14} />}
      valor={opcionActual(orden)}
      opciones={opcionesDeOrden(orden)}
      onChange={onChange}
      className={conCabecera ? 'lg:hidden' : undefined}
    />
  );
}

/** Un filtro en un desplegable, para cuando otra fila de botones no aporta. */
export function SelectorFiltro({
  nombre,
  todos,
  valor,
  opciones,
  onChange,
}: {
  /** El dato por el que se filtra («Tipo»): el botón del móvil cuando no hay nada elegido. */
  nombre: string;
  /** La opción sin filtro («Todos los tipos»). */
  todos: string;
  valor: string;
  opciones: readonly { valor: string; texto: string }[];
  onChange: (valor: string) => void;
}) {
  return (
    <Desplegable
      etiqueta={`Filtrar por ${nombre.toLowerCase()}`}
      boton={opciones.find((o) => o.valor === valor)?.texto ?? nombre}
      icono={<ListFilter size={14} />}
      valor={valor}
      opciones={[{ valor: '', texto: todos }, ...opciones]}
      onChange={onChange}
    />
  );
}

/** Título de columna que ordena la lista. La flecha solo sale en la columna que manda. */
export function ColumnaOrden<T>({ orden, clave, onChange, className }: { orden: Orden<T>; clave: string; onChange: (valor: string) => void; className?: string }) {
  const columna = orden.columnas.find((c) => c.clave === clave);
  if (!columna) return null;
  const sentido = sentidoDe(orden, clave);
  const siguiente = alPulsar(orden, clave);
  const Flecha = sentido === 'desc' ? ArrowDown : ArrowUp;
  return (
    <button
      type="button"
      onClick={() => onChange(siguiente)}
      title={`Ordenar por ${textoDeOrden(orden, siguiente)}`}
      aria-label={`Ordenar por ${textoDeOrden(orden, siguiente)}`}
      className={cx('eyebrow inline-flex items-center gap-1 rounded transition-colors duration-[--dur-1] hover:text-txt', sentido ? 'text-txt' : 'text-subtle', className)}
    >
      {columna.texto}
      {sentido && <Flecha size={11} aria-hidden />}
    </button>
  );
}

interface Accion {
  texto: string;
  icono: React.ReactNode;
  onClick: () => void;
}

/** Descarga un fichero del servidor: el navegador lo guarda sin salir de la página. */
export function descargar(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  a.click();
}

/** Acciones que acompañan a la principal: botones en el ordenador y un menú en el móvil. */
export function AccionesSecundarias({ acciones }: { acciones: Accion[] }) {
  const [abierto, setAbierto] = useState(false);
  return (
    <>
      {acciones.map((a) => (
        <Button key={a.texto} variant="secondary" onClick={a.onClick} className="max-sm:hidden">
          {a.icono} {a.texto}
        </Button>
      ))}
      <div className="relative sm:hidden">
        <Button variant="secondary" className="w-9 !px-0" onClick={() => setAbierto((v) => !v)} aria-label="Más acciones" aria-haspopup="menu" aria-expanded={abierto}>
          <MoreHorizontal size={16} />
        </Button>
        <Menu open={abierto} onClose={() => setAbierto(false)}>
          {acciones.map((a) => (
            <MenuItem
              key={a.texto}
              icon={a.icono}
              className="max-sm:py-2.5"
              onClick={() => {
                setAbierto(false);
                a.onClick();
              }}
            >
              {a.texto}
            </MenuItem>
          ))}
        </Menu>
      </div>
    </>
  );
}

/** Un parámetro de la dirección; vacío, se retira. */
export function useParametro(nombre: string): [string, (valor: string) => void] {
  const [params, setParams] = useSearchParams();
  const poner = (valor: string) =>
    setParams(
      (antes) => {
        const p = new URLSearchParams(antes);
        if (valor) p.set(nombre, valor);
        else p.delete(nombre);
        return p;
      },
      { replace: true },
    );
  return [params.get(nombre) ?? '', poner];
}

/**
 * El texto de la búsqueda, que pasa a la dirección (`?q=`) con una pausa:
 * reescribirla en cada tecla hace trabajar al enrutador sin que nadie llegue a
 * copiar esa dirección. Si la dirección cambia por otro lado (un enlace,
 * «Restablecer filtros»), manda ella.
 */
export function useBusqueda(): [string, (texto: string) => void] {
  const [params, setParams] = useSearchParams();
  const enDireccion = params.get('q') ?? '';
  const [texto, setTexto] = useState(enDireccion);
  const ultima = useRef(enDireccion);
  useEffect(() => {
    if (enDireccion === ultima.current) return;
    ultima.current = enDireccion;
    setTexto(enDireccion);
  }, [enDireccion]);
  useEffect(() => {
    const q = texto.trim();
    if (q === ultima.current) return;
    const t = window.setTimeout(() => {
      ultima.current = q;
      const next = new URLSearchParams(params);
      if (q) next.set('q', q);
      else next.delete('q');
      setParams(next, { replace: true });
    }, 300);
    return () => window.clearTimeout(t);
  }, [texto, params, setParams]);
  return [texto, setTexto];
}

/** El orden de la lista, en la dirección (`?orden=`). */
export function useOrden<T>(columnas: readonly Columna<T>[], inicial: string): [Orden<T>, (valor: string) => void] {
  const [pedido, poner] = useParametro('orden');
  const orden = useMemo(() => leerOrden(pedido, columnas, inicial), [pedido, columnas, inicial]);
  return [orden, (valor) => poner(valor === inicial ? '' : valor)];
}
