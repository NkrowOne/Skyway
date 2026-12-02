import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { Building2, Calculator, CreditCard, Plus, SlidersHorizontal } from 'lucide-react';
import { api } from '../api';
import { Button, Chip, EmptyState, ErrorState, Field, Modal, Skeleton, StatusBadge, useToast } from '../components/ui';
import { MiniMeter } from '../components/QuotaMeter';
import { CalculadoraNecesidades } from '../components/CalculadoraNecesidades';
import { fmtCapacidad, fmtNucleos } from '../components/formatoCuota';
import { Me, ModuleDef, NecesidadesEntrada, Plan, PropuestaCuenta, Workspace, WorkspaceListItem } from '../types';
import { cx, fmtMb, fmtMoney } from '../utils';

const round2 = (n: number) => Math.round(n * 100) / 100;

function PlanPill({ workspace }: { workspace: Workspace }) {
  return (
    <Chip size="sm" tone="info" icon={<CreditCard size={9} aria-hidden />}>
      {workspace.plan ? workspace.plan.name : 'sin plan'}
    </Chip>
  );
}

/**
 * Marca del ajuste según uso en la tarjeta. Solo se marca lo que pide una
 * decisión: con la cuota adecuada o sin datos no se añade nada, para que la
 * marca siga llamando la atención cuando aparece.
 */
function AjusteMarca({ veredicto }: { veredicto: NonNullable<WorkspaceListItem['ajuste']>['veredicto'] | undefined }) {
  if (veredicto === 'ampliar') {
    return (
      <Chip size="sm" tone="warn" dot title="Su pico de consumo de los últimos 30 días está cerca de la cuota">
        Cerca de la cuota
      </Chip>
    );
  }
  if (veredicto === 'reducir') {
    return (
      <Chip size="sm" tone="neutral" dot title="Su pico de consumo de los últimos 30 días está muy por debajo de la cuota">
        Muy por debajo de la cuota
      </Chip>
    );
  }
  return null;
}

function WorkspaceCard({ workspace }: { workspace: WorkspaceListItem }) {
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
        <div className="flex shrink-0 flex-col items-end gap-1.5">
          <StatusBadge tone={suspended ? 'warn' : 'ok'} label={suspended ? 'suspendida' : 'activa'} dot={!suspended} pulse={false} />
          <AjusteMarca veredicto={workspace.ajuste?.veredicto} />
        </div>
      </div>

      <div className="mt-4 flex flex-col gap-2.5">
        <MiniMeter label="CPU" used={a.cpuCores} ceiling={q.cpuCores} format={(n) => `${round2(n)}`} />
        <MiniMeter label="RAM" used={a.memoryMb} ceiling={q.memoryMb} format={fmtMb} />
        <MiniMeter label="Disco" used={a.diskMb} ceiling={q.diskMb} format={fmtMb} />
      </div>

      <div className="mt-4 flex items-center justify-between border-t border-line pt-3 text-xs text-subtle">
        <div className="flex items-center gap-3">
          <span className={cx('tnum', countTone(a.projects, q.maxProjects))}>{a.projects}/{q.maxProjects} proy.</span>
          <span className={cx('tnum', countTone(a.services, q.maxServices))}>{a.services}/{q.maxServices} serv.</span>
          <span className={cx('tnum', countTone(a.members, q.maxMembers))}>{a.members}/{q.maxMembers} usu.</span>
        </div>
        <PlanPill workspace={workspace} />
      </div>
    </Link>
  );
}

interface Draft {
  name: string;
  planId: string;
  billingEmail: string;
  billingDay: string;
  /** Propuesta de la calculadora: con cuota y módulos solo si es a medida. */
  propuesta: PropuestaCuenta | null;
  /** Última entrada de la calculadora, para retocarla al volver a abrirla. */
  entrada: NecesidadesEntrada | null;
}
const EMPTY: Draft = { name: '', planId: '', billingEmail: '', billingDay: '1', propuesta: null, entrada: null };

const contar = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`;

/** Lo que se ha traído de la calculadora, a la vista antes de crear la cuenta. */
function PropuestaAplicada({
  propuesta,
  plan,
  etiquetaModulo,
  onModificar,
  onQuitar,
}: {
  propuesta: PropuestaCuenta;
  plan: Plan | undefined;
  etiquetaModulo: (key: string) => string;
  onModificar: () => void;
  onQuitar: () => void;
}) {
  const o = propuesta.overrides;
  return (
    <div className="rounded-lg border border-line bg-bg px-3.5 py-3 text-xs leading-5">
      <p className="text-sm font-medium text-txt">{o ? 'Cuota a medida según necesidades' : 'Plan elegido según necesidades'}</p>
      {o ? (
        <p className="tnum mt-0.5 text-sub">
          {fmtNucleos(o.cpuCores)} de CPU, {fmtCapacidad(o.memoryMb)} de memoria, {fmtCapacidad(o.diskMb)} de disco,{' '}
          {contar(o.maxProjects, 'proyecto', 'proyectos')}, {contar(o.maxServices, 'servicio', 'servicios')} y{' '}
          {contar(o.maxMembers, 'persona', 'personas')}.{plan ? ` Precio de partida: plan ${plan.name}.` : ''}
        </p>
      ) : (
        <p className="mt-0.5 text-sub">
          {plan ? `El plan ${plan.name} cubre todo lo calculado: la cuenta heredará su cuota.` : 'La cuenta usará la cuota mínima.'}
        </p>
      )}
      {propuesta.modules && propuesta.modules.length > 0 && (
        <p className="mt-1 text-subtle">Módulos: {propuesta.modules.map(etiquetaModulo).join(', ')}.</p>
      )}
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        <button type="button" onClick={onModificar} className="font-medium text-acc-soft hover:underline">
          Modificar el cálculo
        </button>
        {o && (
          <button type="button" onClick={onQuitar} className="text-sub hover:text-txt hover:underline">
            Quitar la cuota a medida
          </button>
        )}
      </div>
    </div>
  );
}

export default function WorkspacesPage() {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const isAdmin = me.data?.user?.role === 'admin';
  const isOwner = me.data?.user?.role === 'owner';

  // El propietario no ve un listado: va directo a su cuenta.
  useEffect(() => {
    if (isOwner && me.data?.user?.workspaceId) navigate(`/workspaces/${me.data.user.workspaceId}`, { replace: true });
  }, [isOwner, me.data, navigate]);

  const workspaces = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => api.get<{ workspaces: WorkspaceListItem[] }>('/workspaces'),
    enabled: !isOwner,
  });
  // `!!`: `isAdmin` es undefined mientras `me` carga, y eso react-query lo lee como «activada».
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api.get<{ plans: Plan[] }>('/plans'), enabled: !!isAdmin, staleTime: 60_000 });

  const [draft, setDraft] = useState<Draft | null>(null);
  // El alta tiene dos pasos en el mismo diálogo: los datos de la cuenta y,
  // si se pide, la calculadora. Volver de ella no pierde lo ya escrito.
  const [paso, setPaso] = useState<'datos' | 'calculo'>('datos');
  const modules = useQuery({
    queryKey: ['modules'],
    queryFn: () => api.get<{ modules: ModuleDef[] }>('/modules'),
    enabled: !!isAdmin && !!draft,
    staleTime: 300_000,
  });
  const etiquetaModulo = (key: string) => modules.data?.modules.find((m) => m.key === key)?.label ?? key;

  const nuevaCuenta = () => {
    setDraft({ ...EMPTY, planId: plans.data?.plans.find((p) => p.is_default)?.id ?? '' });
    setPaso('datos');
  };

  const create = useMutation({
    mutationFn: () => {
      const d = draft!;
      return api.post<{ workspace: Workspace }>('/workspaces', {
        name: d.name.trim(),
        planId: d.planId || null,
        billingEmail: d.billingEmail.trim() || null,
        billingDay: Number(d.billingDay) || 1,
        // A medida, la cuenta nace ya con la cuota y los módulos calculados.
        ...(d.propuesta?.overrides ?? {}),
        ...(d.propuesta?.modules ? { modules: d.propuesta.modules } : {}),
      });
    },
    onSuccess: (res) => {
      toast('Cuenta creada', 'ok');
      setDraft(null);
      queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      navigate(`/workspaces/${res.workspace.id}`);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Alfabético por nombre (copia: la caché de react-query no se muta).
  const list = useMemo(
    () => [...(workspaces.data?.workspaces ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'es')),
    [workspaces.data?.workspaces],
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
      <div className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Cuentas y clientes</h1>
          <p className="mt-1.5 text-sm text-sub">
            Cada cuenta agrupa los proyectos de un cliente bajo una cuota de recursos compartida y su facturación
          </p>
        </div>
        {isAdmin && (
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => navigate('/plans')}>
              <SlidersHorizontal size={15} /> Planes
            </Button>
            <Button onClick={nuevaCuenta}>
              <Plus size={15} /> Nueva cuenta
            </Button>
          </div>
        )}
      </div>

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

      {workspaces.data && list.length === 0 && (
        <div className="card flex flex-col items-center gap-3 py-16 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-surface2 text-acc-soft">
            <Building2 size={22} />
          </span>
          <p className="max-w-sm text-sm text-sub">
            Todavía no hay cuentas de cliente. Crea una para asignarle recursos, módulos y usuarios propios.
          </p>
          {isAdmin && (
            <Button onClick={nuevaCuenta}>
              <Plus size={15} /> Nueva cuenta
            </Button>
          )}
        </div>
      )}

      {list.length > 0 && (
        <div className="stagger grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4">
          {list.map((w) => (
            <WorkspaceCard key={w.id} workspace={w} />
          ))}
        </div>
      )}

      <Modal open={!!draft} onClose={() => setDraft(null)} title="Nueva cuenta de cliente" wide={paso === 'calculo'}>
        {draft && paso === 'calculo' && (
          <CalculadoraNecesidades
            inicial={draft.entrada ?? undefined}
            cancelarLabel="Volver"
            onCancel={() => setPaso('datos')}
            onApply={(propuesta, entrada) => {
              setDraft((d) => d && { ...d, planId: propuesta.planId ?? '', propuesta, entrada });
              setPaso('datos');
            }}
          />
        )}
        {draft && paso === 'datos' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (draft.name.trim()) create.mutate();
            }}
            className="flex flex-col gap-3.5"
          >
            <Field label="Nombre del cliente" hint="Por ejemplo: Acme S.L.">
              <input className="input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus required />
            </Field>
            <Field label="Plan" hint="Define los recursos incluidos y el precio; puede ajustarse después a medida">
              {/* Elegir otro plan a mano descarta la propuesta: sus módulos se
                  calcularon sobre el plan de partida anterior. */}
              <select className="input" value={draft.planId} onChange={(e) => setDraft({ ...draft, planId: e.target.value, propuesta: null })}>
                <option value="">Sin plan (cuota mínima)</option>
                {(plans.data?.plans ?? [])
                  .filter((p) => !p.archived)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.price_cents === 0 ? 'gratis' : `${fmtMoney(p.price_cents, p.currency)} al ${p.interval === 'yearly' ? 'año' : 'mes'}`})
                    </option>
                  ))}
              </select>
            </Field>
            {draft.propuesta ? (
              <PropuestaAplicada
                propuesta={draft.propuesta}
                plan={plans.data?.plans.find((p) => p.id === draft.propuesta?.planId)}
                etiquetaModulo={etiquetaModulo}
                onModificar={() => setPaso('calculo')}
                onQuitar={() => setDraft({ ...draft, propuesta: null })}
              />
            ) : (
              <div>
                <Button variant="outline" size="sm" onClick={() => setPaso('calculo')}>
                  <Calculator size={13} aria-hidden /> Calcular según necesidades
                </Button>
              </div>
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Correo electrónico de facturación" hint="Opcional">
                <input className="input" type="email" autoComplete="email" autoCapitalize="none" value={draft.billingEmail} onChange={(e) => setDraft({ ...draft, billingEmail: e.target.value })} placeholder="pagos@acme.com" />
              </Field>
              <Field label="Día de cobro" hint="1–28 del mes">
                <input className="input tnum" type="number" inputMode="numeric" min={1} max={28} value={draft.billingDay} onChange={(e) => setDraft({ ...draft, billingDay: e.target.value })} />
              </Field>
            </div>
            <div className="mt-1.5 flex justify-end gap-2">
              <Button variant="ghost" type="button" onClick={() => setDraft(null)}>
                Cancelar
              </Button>
              <Button type="submit" loading={create.isPending} disabled={!draft.name.trim()}>
                Crear cuenta
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
