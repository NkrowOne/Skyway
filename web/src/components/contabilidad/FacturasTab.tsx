import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Receipt, Search } from 'lucide-react';
import { cx, fmtMoney } from '../../utils';
import { Button, Chip, EmptyState, ErrorState, Skeleton } from '../ui';
import { useAccionesFactura } from './AccionesFactura';
import { FILTROS_ESTADO, FiltroEstado, contarPorEstado, filtrarFacturas, filtroDe, totalDe } from './contabilidad';
import { useFacturas, usePerfil } from './datos';
import { CabeceraFacturas, FilaFactura } from './FilaFactura';
import { ENLACE_BOTON } from './Seccion';

/** Cuántas filas se pintan de una vez; el resto, con «Mostrar más». */
const PAGINA = 50;

/**
 * Todas las facturas de todas las cuentas, con búsqueda y filtro de estado. El
 * filtro y la búsqueda viven en la URL (`?tab=facturas&estado=draft&q=…`) para
 * poder enlazar una vista concreta, como «borradores por emitir» desde el resumen.
 */
export function FacturasTab() {
  const [params, setParams] = useSearchParams();
  const estado = filtroDe(params.get('estado'));
  const [texto, setTexto] = useState(params.get('q') ?? '');
  const [visibles, setVisibles] = useState(PAGINA);
  const facturas = useFacturas();
  const perfil = usePerfil();
  const acciones = useAccionesFactura();

  // La búsqueda pasa a la URL con una pausa: reescribirla en cada tecla hace
  // trabajar al enrutador sin que nadie llegue a copiar esa dirección.
  useEffect(() => {
    const t = window.setTimeout(() => {
      const q = texto.trim();
      if ((params.get('q') ?? '') === q) return;
      const p = new URLSearchParams(params);
      if (q) p.set('q', q);
      else p.delete('q');
      setParams(p, { replace: true });
    }, 300);
    return () => window.clearTimeout(t);
  }, [texto, params, setParams]);

  const setEstado = (e: FiltroEstado) => {
    const p = new URLSearchParams(params);
    if (e) p.set('estado', e);
    else p.delete('estado');
    setParams(p, { replace: true });
    setVisibles(PAGINA);
  };

  // Lo más reciente, arriba. Copia: la caché de react-query no se ordena en el sitio.
  const todas = useMemo(
    () =>
      [...(facturas.data?.invoices ?? [])].sort(
        (a, b) => (b.issued_at ?? b.created_at ?? b.period_start) - (a.issued_at ?? a.created_at ?? a.period_start),
      ),
    [facturas.data],
  );
  // Los contadores siguen a la búsqueda pero no al estado elegido: así se ve
  // cuántas hay en cada uno sin tener que ir probando.
  const porTexto = useMemo(() => filtrarFacturas(todas, { texto }), [todas, texto]);
  const cuenta = useMemo(() => contarPorEstado(porTexto), [porTexto]);
  const lista = useMemo(() => filtrarFacturas(porTexto, { estado }), [porTexto, estado]);
  const total = totalDe(lista.filter((f) => f.status !== 'void'));
  const conTarjeta = !!perfil.data?.stripe.hasSecretKey;

  return (
    <section className="card">
      <div className="flex flex-col gap-3 border-b border-line px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="-mx-1 flex min-w-0 gap-1 overflow-x-auto px-1 [scrollbar-width:none]" role="group" aria-label="Filtrar por estado">
          {FILTROS_ESTADO.map((f) => (
            <Chip key={f.key || 'todas'} active={estado === f.key} onClick={() => setEstado(f.key)}>
              {f.label} <span className="tnum text-subtle">{cuenta[f.key]}</span>
            </Chip>
          ))}
        </div>
        <label className="relative block w-full lg:w-72">
          <span className="sr-only">Buscar facturas</span>
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" aria-hidden />
          <input
            className="input pl-8"
            type="search"
            value={texto}
            onChange={(e) => {
              setTexto(e.target.value);
              setVisibles(PAGINA);
            }}
            placeholder="Número, cliente o NIF"
          />
        </label>
      </div>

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
          description="Las facturas se crean en la ficha de cada cuenta: se genera la del ciclo o se crea una a medida. Con la facturación automática, el borrador de cada ciclo aparece aquí al llegar el día de cobro."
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
          description="Prueba con otro estado o con otro texto de búsqueda."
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
          <CabeceraFacturas />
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
