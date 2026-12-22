import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Receipt } from 'lucide-react';
import { ordenarPor } from '../../orden';
import { cx, fmtMoney } from '../../utils';
import { BarraLista, Buscador, FilaFiltros, SelectorOrden, useBusqueda, useOrden, useParametro } from '../listas';
import { Button, Chip, EmptyState, ErrorState, Skeleton } from '../ui';
import { useAccionesFactura } from './AccionesFactura';
import { COLUMNAS_FACTURAS, FILTROS_ESTADO, FiltroEstado, contarPorEstado, filtrarFacturas, filtroDe, totalDe } from './contabilidad';
import { useFacturas, usePerfil } from './datos';
import { CabeceraFacturas, FilaFactura } from './FilaFactura';
import { ENLACE_BOTON } from './Seccion';

/** Cuántas filas se pintan de una vez; el resto, con «Mostrar más». */
const PAGINA = 50;

/**
 * Todas las facturas de todas las cuentas. El filtro, la búsqueda y el orden
 * viven en la URL (`?tab=facturas&estado=draft&q=…&orden=importe`) para poder
 * enlazar una vista concreta, como «borradores por emitir» desde el resumen.
 */
export function FacturasTab() {
  const [pedido, ponerEstado] = useParametro('estado');
  const estado = filtroDe(pedido);
  const [texto, ponerTexto] = useBusqueda();
  const [orden, setOrden] = useOrden(COLUMNAS_FACTURAS, 'fecha');
  const [visibles, setVisibles] = useState(PAGINA);
  const facturas = useFacturas();
  const perfil = usePerfil();
  const acciones = useAccionesFactura();

  // Otra búsqueda u otro filtro es otra lista: vuelve a la primera página.
  const setTexto = (t: string) => {
    ponerTexto(t);
    setVisibles(PAGINA);
  };
  const setEstado = (e: FiltroEstado) => {
    ponerEstado(e);
    setVisibles(PAGINA);
  };

  const todas = useMemo(() => ordenarPor(facturas.data?.invoices ?? [], orden), [facturas.data, orden]);
  // Los contadores siguen a la búsqueda pero no al estado elegido: así se ve
  // cuántas hay en cada uno sin tener que ir probando.
  const porTexto = useMemo(() => filtrarFacturas(todas, { texto }), [todas, texto]);
  const cuenta = useMemo(() => contarPorEstado(porTexto), [porTexto]);
  const lista = useMemo(() => filtrarFacturas(porTexto, { estado }), [porTexto, estado]);
  const total = totalDe(lista.filter((f) => f.status !== 'void'));
  const conTarjeta = !!perfil.data?.stripe.hasSecretKey;

  return (
    <section className="card">
      <BarraLista
        className="border-b border-line px-4 py-3"
        filtros={
          <FilaFiltros etiqueta="Filtrar por estado">
            {FILTROS_ESTADO.map((f) => (
              <Chip key={f.key || 'todas'} active={estado === f.key} onClick={() => setEstado(f.key)}>
                {f.label} <span className="tnum text-subtle">{cuenta[f.key]}</span>
              </Chip>
            ))}
          </FilaFiltros>
        }
      >
        <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar facturas" marcador="Número, cliente o NIF" />
        <SelectorOrden orden={orden} onChange={setOrden} conCabecera />
      </BarraLista>

      {facturas.isError ? (
        <ErrorState title="No se han podido cargar las facturas" error={facturas.error} onRetry={() => facturas.refetch()} retrying={facturas.isFetching} />
      ) : facturas.isLoading ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </div>
      ) : todas.length === 0 ? (
        <EmptyState
          icon={<Receipt />}
          title="Todavía no hay facturas"
          description="Se crean en la ficha de cada cuenta."
          action={
            <Link to="/workspaces" className={ENLACE_BOTON}>
              Ir a «Cuentas y clientes»
            </Link>
          }
        />
      ) : lista.length === 0 ? (
        <EmptyState
          icon={<Receipt />}
          title="Ninguna factura coincide"
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setTexto('');
                setEstado('');
              }}
            >
              Restablecer filtros
            </Button>
          }
        />
      ) : (
        <>
          <CabeceraFacturas orden={orden} onOrden={setOrden} />
          <div className={cx('divide-y divide-line transition-opacity', facturas.isFetching && 'opacity-80')}>
            {lista.slice(0, visibles).map((inv) => (
              <FilaFactura key={inv.id} inv={inv} acciones={acciones} conTarjeta={conTarjeta} />
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-line px-4 py-3 text-xs text-subtle">
            <p className="tnum">
              {lista.length === 1 ? '1 factura' : `${lista.length} facturas`}
              {total && (
                <>
                  {' · '}
                  <span className="text-sub">{fmtMoney(total.cents, total.currency)}</span>
                  {estado === '' && cuenta.void > 0 ? ' sin contar las anuladas' : ''}
                </>
              )}
            </p>
            {lista.length > visibles && (
              <Button variant="secondary" size="sm" onClick={() => setVisibles((n) => n + PAGINA)}>
                Mostrar más
              </Button>
            )}
          </div>
        </>
      )}
      {acciones.dialogo}
    </section>
  );
}
