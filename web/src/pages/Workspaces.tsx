import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { Building2, CreditCard, Rocket, SlidersHorizontal, UserPlus } from 'lucide-react';
import { api } from '../api';
import { AccionesSecundarias, BarraLista, Buscador, FilaFiltros, SelectorOrden, useBusqueda, useOrden, useParametro } from '../components/listas';
import { Button, Chip, EmptyState, ErrorState, PageHeader, Skeleton, StatusBadge } from '../components/ui';
import { AltaClienteModal } from '../components/negocio/AltaCliente';
import { MiniMeter } from '../components/QuotaMeter';
import { COLUMNAS_CUENTAS, FILTROS_CUENTA, buscarCuentas, contarCuentas, filtrarCuentas, filtroCuentaDe, recursoMasLleno, recursosDe } from '../cuentas';
import { useMediaQuery } from '../hooks';
import { ordenarPor } from '../orden';
import { Me, Plan, Workspace } from '../types';
import { cx, fmtMb } from '../utils';

const FORMATO = { CPU: (n: number) => `${Math.round(n * 100) / 100}`, RAM: fmtMb, Disco: fmtMb };

function PlanPill({ workspace }: { workspace: Workspace }) {
  return (
    <Chip size="sm" tone="info" icon={<CreditCard size={9} aria-hidden />} className="min-w-0 !shrink">
      <span className="truncate">{workspace.plan ? workspace.plan.name : 'sin plan'}</span>
    </Chip>
  );
}

function WorkspaceCard({ workspace }: { workspace: Workspace }) {
  const q = workspace.quota;
  const a = workspace.allocation;
  const suspended = workspace.status === 'suspended';
  const countTone = (used: number, max: number) => (used > max ? 'text-err' : 'text-sub');
  return (
    <Link to={`/workspaces/${workspace.id}`} className="card card-hover block p-5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-line bg-surface2 text-acc-soft">
            <Building2 size={16} />
          </span>
          <div className="min-w-0">
            <h3 className="truncate text-base font-semibold">{workspace.name}</h3>
            <p className="font-mono text-xs text-subtle">{workspace.slug}</p>
          </div>
        </div>
        <StatusBadge tone={suspended ? 'warn' : 'ok'} label={suspended ? 'suspendida' : 'activa'} dot={!suspended} pulse={false} />
      </div>

      <div className="mt-4 flex flex-col gap-2.5">
        {recursosDe(workspace).map((r) => (
          <MiniMeter key={r.nombre} label={r.nombre} used={r.usado} ceiling={r.tope} format={FORMATO[r.nombre]} />
        ))}
      </div>

      <div className="mt-4 flex items-center justify-between gap-3 border-t border-line pt-3 text-xs text-subtle">
        <div className="flex shrink-0 items-center gap-3">
          <span className={cx('tnum', countTone(a.projects, q.maxProjects))}>{a.projects}/{q.maxProjects} proy.</span>
          <span className={cx('tnum', countTone(a.services, q.maxServices))}>{a.services}/{q.maxServices} serv.</span>
          <span className={cx('tnum', countTone(a.members, q.maxMembers))}>{a.members}/{q.maxMembers} usu.</span>
        </div>
        <PlanPill workspace={workspace} />
      </div>
    </Link>
  );
}

/** Una cuenta en el móvil: una fila con su nombre, su estado y el recurso más lleno. Las tres barras, en su ficha. */
function FilaCuenta({ workspace }: { workspace: Workspace }) {
  const { projects } = workspace.allocation;
  const lleno = recursoMasLleno(workspace);
  return (
    <Link to={`/workspaces/${workspace.id}`} className="flex items-start justify-between gap-3 px-4 py-3 transition-colors hover:bg-surface2/60 focus-visible:outline-offset-[-2px]">
      <div className="min-w-0">
        <p className="line-clamp-2 break-words text-sm font-medium text-txt">{workspace.name}</p>
        <p className="mt-0.5 text-xs text-subtle">
          {workspace.plan?.name ?? 'Sin plan'} · {projects === 1 ? '1 proyecto' : `${projects} proyectos`}
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <StatusBadge tone={workspace.status === 'suspended' ? 'warn' : 'ok'} label={workspace.status === 'suspended' ? 'suspendida' : 'activa'} pulse={false} />
        {lleno.pct > 0 && (
          <span className={cx('text-xs tnum', lleno.pct > 100 ? 'text-err' : lleno.pct >= 90 ? 'text-warn' : 'text-sub')}>
            {lleno.nombre} {lleno.pct}&nbsp;%
          </span>
        )}
      </div>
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

  const movil = useMediaQuery('(max-width: 639px)');
  const [pedido, setFiltro] = useParametro('estado');
  const filtro = filtroCuentaDe(pedido);
  const [texto, setTexto] = useBusqueda();
  const [orden, setOrden] = useOrden(COLUMNAS_CUENTAS, 'nombre');
  const todas = workspaces.data?.workspaces;
  // Los contadores siguen a la búsqueda, no al filtro: se ve cuántas hay en cada uno sin probarlos.
  const buscadas = useMemo(() => buscarCuentas(todas ?? [], texto), [todas, texto]);
  const cuantas = useMemo(() => contarCuentas(buscadas), [buscadas]);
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
        <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="card p-5">
              <div className="flex items-center gap-2.5">
                <Skeleton className="h-9 w-9 rounded-[10px]" />
                <Skeleton className="h-4 w-32" />
              </div>
              <Skeleton className="mt-5 h-2.5 w-full rounded-full" />
              <Skeleton className="mt-2.5 h-2.5 w-full rounded-full" />
              <Skeleton className="mt-2.5 h-2.5 w-full rounded-full" />
            </div>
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
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-surface2 text-acc-soft">
            <Building2 size={22} />
          </span>
          <p className="max-w-sm text-sm text-sub">
            Todavía no hay cuentas de cliente.
          </p>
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
        // En el móvil, las filas siguen dentro de la misma tarjeta; en el escritorio, cada cuenta es una tarjeta.
        <section className={cx('card overflow-hidden', !movil && list.length > 0 && 'mb-4')}>
          <BarraLista
            className={cx('px-4 py-3', (movil || list.length === 0) && 'border-b border-line')}
            filtros={
              <FilaFiltros etiqueta="Filtrar por estado">
                {FILTROS_CUENTA.map((f) => (
                  <Chip key={f.key || 'todas'} active={filtro === f.key} onClick={() => setFiltro(f.key)}>
                    {f.label} <span className="tnum text-subtle">{cuantas[f.key]}</span>
                  </Chip>
                ))}
              </FilaFiltros>
            }
          >
            <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar cuentas" marcador="Nombre, NIF o plan" />
            <SelectorOrden orden={orden} onChange={setOrden} />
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
            movil && (
              <div className="divide-y divide-line">
                {list.map((w) => (
                  <FilaCuenta key={w.id} workspace={w} />
                ))}
              </div>
            )
          )}
        </section>
      )}

      {list.length > 0 && !movil && (
        <div className="stagger grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4">
          {list.map((w) => (
            <WorkspaceCard key={w.id} workspace={w} />
          ))}
        </div>
      )}

      <AltaClienteModal open={alta} onClose={() => setAlta(false)} defaultPlanId={planPorDefecto} />
    </div>
  );
}
