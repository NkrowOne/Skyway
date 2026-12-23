import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { Building2, Rocket, SlidersHorizontal, UserPlus } from 'lucide-react';
import { api } from '../api';
import { AccionesSecundarias, BarraLista, Buscador, CabeceraLista, ColumnaOrden, FiltroUnico, SelectorOrden, useBusqueda, useOrden, useParametro } from '../components/listas';
import { Button, EmptyState, ErrorState, PageHeader, Skeleton, StatusBadge } from '../components/ui';
import { AltaClienteModal } from '../components/negocio/AltaCliente';
import { COLUMNAS_CUENTAS, FILTROS_CUENTA, buscarCuentas, contarCuentas, filtrarCuentas, filtroCuentaDe, recursoMasLleno } from '../cuentas';
import { ordenarPor } from '../orden';
import { Me, Plan, Workspace } from '../types';
import { cx, fmtDate, fmtPct } from '../utils';

const REJILLA = 'lg:grid-cols-[minmax(0,1fr)_140px_190px_92px_104px_112px] lg:gap-x-4';

/** El recurso más lleno de la cuenta: es el que la limita. Los tres, en su ficha. */
function Uso({ workspace }: { workspace: Workspace }) {
  const { nombre, pct } = recursoMasLleno(workspace);
  const tono = pct > 100 ? 'err' : pct >= 90 ? 'warn' : null;
  if (pct === 0)
    return (
      <span className="text-subtle max-lg:hidden">
        <span aria-hidden>—</span>
        <span className="sr-only">Sin uso</span>
      </span>
    );
  return (
    <span className="inline-flex items-center gap-2.5">
      <span aria-hidden className="h-1 w-20 overflow-hidden rounded-full bg-surface3 max-lg:hidden">
        <span
          className={cx('block h-full origin-left rounded-full', tono === 'err' ? 'bg-err' : tono === 'warn' ? 'bg-warn' : 'bg-sub')}
          style={{ transform: `scaleX(${Math.min(1, pct / 100)})` }}
        />
      </span>
      <span className={cx('tnum', tono === 'err' ? 'text-err' : tono === 'warn' ? 'text-warn' : 'text-sub')}>
        {nombre} {fmtPct(pct)}
      </span>
    </span>
  );
}

/** Una cuenta: columnas en el ordenador y dos líneas en el móvil. */
function FilaCuenta({ workspace: w }: { workspace: Workspace }) {
  const { projects } = w.allocation;
  const suspendida = w.status === 'suspended';
  const plan = w.plan?.name ?? 'Sin plan';
  return (
    <Link
      to={`/workspaces/${w.id}`}
      className={cx(
        'grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-0.5 px-4 py-3 text-sm transition-colors duration-[--dur-1] hover:bg-surface2/60 focus-visible:outline-offset-[-2px] lg:min-h-[52px] lg:items-center lg:py-2',
        REJILLA,
      )}
    >
      <span className={cx('line-clamp-2 min-w-0 break-words text-base font-medium leading-5 text-txt lg:line-clamp-1', !suspendida && 'max-lg:col-span-2')} title={w.name}>
        {w.name}
      </span>
      <span className={cx('min-w-0 truncate max-lg:hidden', w.plan ? 'text-sub' : 'text-subtle')}>{plan}</span>
      <span className="max-lg:order-4 max-lg:justify-self-end max-lg:text-xs">
        <Uso workspace={w} />
      </span>
      <span className={cx('tnum max-lg:hidden', projects > w.quota.maxProjects ? 'text-err' : 'text-sub')}>
        {projects} <span className="text-subtle">de {w.quota.maxProjects}</span>
      </span>
      <span className="tnum whitespace-nowrap text-sub max-lg:hidden">{fmtDate(w.created_at)}</span>
      {/* En el móvil solo se señala lo que se sale de lo normal: «Activa» en cada fila no dice nada. */}
      <span className={cx('flex max-lg:order-2 max-lg:justify-self-end', !suspendida && 'max-lg:hidden')}>
        <StatusBadge tone={suspendida ? 'err' : 'ok'} label={suspendida ? 'Suspendida' : 'Activa'} />
      </span>
      <span className="min-w-0 truncate text-xs text-subtle max-lg:order-3 lg:hidden">
        {plan}
        {projects > 0 && ` · ${projects === 1 ? '1 proyecto' : `${projects} proyectos`}`}
      </span>
    </Link>
  );
}

export default function WorkspacesPage() {
  const navigate = useNavigate();

  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const isAdmin = me.data?.user?.role === 'admin';
  const isOwner = me.data?.user?.role === 'owner';

  // El propietario no ve un listado: va directo a su cuenta.
  useEffect(() => {
    if (isOwner && me.data?.user?.workspaceId) navigate(`/workspaces/${me.data.user.workspaceId}`, { replace: true });
  }, [isOwner, me.data, navigate]);

  const workspaces = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => api.get<{ workspaces: Workspace[] }>('/workspaces'),
    enabled: !isOwner,
  });
  // `!!`: `isAdmin` es undefined mientras `me` carga, y eso react-query lo lee como «activada».
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api.get<{ plans: Plan[] }>('/plans'), enabled: !!isAdmin, staleTime: 60_000 });

  // Alta de cliente en un paso (cuenta, propietario, correo e IA).
  const [alta, setAlta] = useState(false);
  const planPorDefecto = plans.data?.plans.find((p) => p.is_default)?.id ?? '';

  const [pedido, setFiltro] = useParametro('estado');
  const filtro = filtroCuentaDe(pedido);
  const [texto, setTexto] = useBusqueda();
  const [orden, setOrden] = useOrden(COLUMNAS_CUENTAS, 'nombre');
  const todas = workspaces.data?.workspaces;
  // Los contadores siguen a la búsqueda, no al filtro: se ve cuántas hay en cada uno sin probarlos.
  const buscadas = useMemo(() => buscarCuentas(todas ?? [], texto), [todas, texto]);
  const cuantas = useMemo(() => contarCuentas(buscadas), [buscadas]);
  const enTotal = useMemo(() => contarCuentas(todas ?? []), [todas]);
  // Primero por nombre: así las que empatan en otra columna quedan en orden alfabético.
  const list = useMemo(
    () => ordenarPor(filtrarCuentas(buscadas, filtro).sort((a, b) => a.name.localeCompare(b.name, 'es')), orden),
    [buscadas, filtro, orden],
  );

  if (isOwner) {
    // Redirigiendo a su cuenta. Sin cuenta asignada no hay adónde ir: antes la
    // página se quedaba en blanco sin decir nada.
    if (me.data?.user?.workspaceId) return null;
    return (
      <div className="mx-auto max-w-[880px] px-4 py-10">
        <div className="card">
          <EmptyState
            title="Tu usuario no tiene ninguna cuenta de cliente asignada"
            description="Solicita a un administrador que te asigne una cuenta para consultar aquí tus proyectos, cuota y facturas."
          />
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        title="Cuentas y clientes"
        className="mb-6"
        actions={
          isAdmin && (
            <>
              <AccionesSecundarias
                acciones={[
                  { texto: 'Planes', icono: <SlidersHorizontal size={15} />, onClick: () => navigate('/plans') },
                  { texto: 'Alta sin presupuesto', icono: <UserPlus size={15} />, onClick: () => setAlta(true) },
                ]}
              />
              <Button onClick={() => navigate('/launch')}>
                <Rocket size={15} />
                <span>
                  Lanzar<span className="max-sm:sr-only"> cliente</span>
                </span>
              </Button>
            </>
          )
        }
      />

      {workspaces.isLoading && (
        <div className="card flex flex-col gap-3 p-4" aria-busy>
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-9 w-full" />
          ))}
        </div>
      )}

      {workspaces.isError && (
        <div className="card">
          <ErrorState
            title="No se han podido cargar las cuentas"
            error={workspaces.error}
            onRetry={() => workspaces.refetch()}
            retrying={workspaces.isFetching}
          />
        </div>
      )}

      {todas?.length === 0 && (
        <div className="card flex flex-col items-center gap-3 py-16 text-center">
          <Building2 size={24} className="text-subtle" aria-hidden />
          <p className="max-w-sm text-sm text-sub">Todavía no hay cuentas de cliente.</p>
          {isAdmin && (
            <div className="flex flex-wrap justify-center gap-2">
              <Button onClick={() => navigate('/launch')}>
                <Rocket size={15} /> Lanzar cliente
              </Button>
              <Button variant="secondary" onClick={() => setAlta(true)}>
                <UserPlus size={15} /> Alta sin presupuesto
              </Button>
            </div>
          )}
        </div>
      )}

      {!!todas?.length && (
        <section className="card overflow-hidden">
          <BarraLista
            className="border-b border-line px-4 py-3"
            filtros={
              <FiltroUnico
                etiqueta="Filtrar por estado"
                valor={filtro}
                onChange={setFiltro}
                opciones={FILTROS_CUENTA.map((f) => ({ ...f, cuenta: cuantas[f.key], cuantas: enTotal[f.key] }))}
              />
            }
          >
            <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar cuentas" marcador="Nombre, NIF o plan" />
            <SelectorOrden orden={orden} onChange={setOrden} conCabecera />
          </BarraLista>
          {list.length === 0 ? (
            <EmptyState
              icon={<Building2 />}
              title="Ninguna cuenta coincide"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setTexto('');
                    setFiltro('');
                  }}
                >
                  Restablecer filtros
                </Button>
              }
            />
          ) : (
            <>
              <CabeceraLista rejilla={REJILLA}>
                {COLUMNAS_CUENTAS.map((c) => (
                  <ColumnaOrden key={c.clave} orden={orden} clave={c.clave} onChange={setOrden} className="justify-self-start" />
                ))}
              </CabeceraLista>
              <div className="divide-y divide-line">
                {list.map((w) => (
                  <FilaCuenta key={w.id} workspace={w} />
                ))}
              </div>
            </>
          )}
        </section>
      )}

      <AltaClienteModal open={alta} onClose={() => setAlta(false)} defaultPlanId={planPorDefecto} />
    </div>
  );
}
