import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRightLeft,
  Boxes,
  Check,
  CreditCard,
  Cpu,
  Download,
  FileCheck,
  Gauge,
  HardDrive,
  KeyRound,
  Layers,
  MailCheck,
  MemoryStick,
  Ban,
  Pause,
  Pencil,
  Play,
  Plus,
  Receipt,
  Rocket,
  Send,
  TrendingDown,
  TrendingUp,
  Trash2,
  Undo2,
  Users2,
} from 'lucide-react';
import { api } from '../api';
import { COUNTRY_OPTIONS, DEFAULT_COUNTRY, countryName } from '../countries';
import { Button, Chip, ConfirmModal, CopyButton, EditorBar, EmptyState, ErrorState, Field, Modal, NumberInput, Segmented, Skeleton, StatusBadge, Tabs, useToast } from '../components/ui';
import { OpcionesDeCatalogo } from '../components/OpcionesDeCatalogo';
import { QuotaMeter } from '../components/QuotaMeter';
import { WorkspaceAiSection } from '../components/ai/WorkspaceAiSection';
import { AvisoDevuelto } from '../components/cuenta/AvisoDevuelto';
import { useEnlaceContrasena } from '../components/cuenta/EnlaceContrasena';
import { ServiciosCuenta } from '../components/cuenta/ServiciosCuenta';
import { RecuperacionAcceso } from '../components/cuenta/RecuperacionAcceso';
import { ServidorCuenta } from '../components/cuenta/ServidorCuenta';
import { estadoDeCuenta } from '../cuentas';
import { ImporteCobrado } from '../components/contabilidad/ImporteCobrado';
import { importesDeCobro, venceEnBreve } from '../components/contabilidad/contabilidad';
// La ficha abre en «Resumen»: las demás pestañas se descargan al abrirlas.
const PresupuestosCuenta = lazy(() => import('../components/negocio/PresupuestosCuenta').then((m) => ({ default: m.PresupuestosCuenta })));
const ActividadTab = lazy(() => import('../components/cuenta/ActividadTab').then((m) => ({ default: m.ActividadTab })));
const CorreoTab = lazy(() => import('../components/cuenta/CorreoTab').then((m) => ({ default: m.CorreoTab })));
const MinutosCuenta = lazy(() => import('../components/cuenta/MinutosCuenta').then((m) => ({ default: m.MinutosCuenta })));
const DatosTab = lazy(() => import('../components/cuenta/DatosTab').then((m) => ({ default: m.DatosTab })));
// Gráficos de la pestaña «Uso».
const UsageBars = lazy(() => import('../components/BillingCharts').then((m) => ({ default: m.UsageBars })));
import {
  BillingProfile,
  ConsumoPrevia,
  ConsumptionMode,
  Invoice,
  InvoicesResponse,
  Me,
  ModuleDef,
  PaymentMethod,
  Plan,
  Product,
  Subscription,
  SubscriptionsResponse,
  WorkspaceAlert,
  WorkspaceApiKey,
  WorkspaceKeysResponse,
  UsageSeries,
  UserRole,
  Workspace,
  WorkspaceMember,
  WorkspaceProject,
  WorkspaceUsage,
} from '../types';
import { SIN_INFORMAR } from '../datosCliente';
import { cobroDe } from '../lanzamiento';
import { cx, fmtAxisTime, fmtDate, fmtMb, fmtMoney, fmtNum, fmtPct, timeAgo, Tone } from '../utils';
import { EnLinea, MenuFila, descargar } from '../components/listas';

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Tramo del historial de plan de la cuenta. `to` en null es el vigente. */
interface PlanPeriod {
  id: string;
  planId: string | null;
  planName: string | null;
  priceCents: number | null;
  currency: string | null;
  interval: string | null;
  from: number;
  to: number | null;
}

interface Detail {
  workspace: Workspace;
  projects: WorkspaceProject[];
  members: WorkspaceMember[];
  planHistory?: PlanPeriod[];
}

// ---------------- Resumen: cuota con redimensionado en vivo ----------------

type QuotaKey = 'cpuCores' | 'memoryMb' | 'diskMb' | 'maxProjects' | 'maxServices' | 'maxMembers';

const DIMS: {
  key: QuotaKey;
  alloc: 'cpuCores' | 'memoryMb' | 'diskMb' | 'projects' | 'services' | 'members';
  label: string;
  icon: React.ReactNode;
  fmt: (n: number) => string;
  step: number;
  min: number;
}[] = [
  { key: 'cpuCores', alloc: 'cpuCores', label: 'CPU', icon: <Cpu size={14} />, fmt: (n) => `${fmtNum(n)} ${n === 1 ? 'núcleo' : 'núcleos'}`, step: 0.5, min: 0.1 },
  { key: 'memoryMb', alloc: 'memoryMb', label: 'Memoria', icon: <MemoryStick size={14} />, fmt: fmtMb, step: 512, min: 128 },
  { key: 'diskMb', alloc: 'diskMb', label: 'Disco', icon: <HardDrive size={14} />, fmt: fmtMb, step: 1024, min: 256 },
  { key: 'maxProjects', alloc: 'projects', label: 'Proyectos', icon: <Boxes size={14} />, fmt: (n) => String(n), step: 1, min: 1 },
  { key: 'maxServices', alloc: 'services', label: 'Servicios', icon: <Layers size={14} />, fmt: (n) => String(n), step: 1, min: 1 },
  { key: 'maxMembers', alloc: 'members', label: 'Usuarios', icon: <Users2 size={14} />, fmt: (n) => String(n), step: 1, min: 1 },
];

type ModoSel = 'heredar' | ConsumptionMode;
const MODO_TXT: Record<ConsumptionMode, string> = { cerrado: 'Cerrado', ampliable: 'Ampliable', sin_tope: 'Sin tope' };
const MODO_AYUDA: Record<ConsumptionMode, string> = {
  cerrado: 'La cuenta no consume más de su cuota: la suma de los límites de sus servicios no la supera. No se factura uso.',
  ampliable: 'Los servicios pueden pasar de la cuota hasta el tope. El consumo por encima de la cuota se factura.',
  sin_tope: 'La cuota no limita el consumo: un servicio sin límite puede usar todos los recursos del servidor.',
};
/** Qué mide «núcleo·h», allí donde aparece. */
const AYUDA_NUCLEO_H = 'Núcleo·h: 1 núcleo al 100 % durante 1 hora. Mide el uso para facturar; no es un límite.';

/**
 * Id local de una línea de factura mientras se edita. Con la posición como
 * clave, borrar una línea del medio reutilizaba los campos de la siguiente y el
 * NumberInput enfocado se quedaba con el texto de la línea borrada.
 */
let lineSeq = 0;
const lineUid = () => `l${Date.now().toString(36)}${++lineSeq}`;

function ResumenTab({ detail, isAdmin, plans, onSaved }: { detail: Detail; isAdmin: boolean; plans: Plan[]; onSaved: () => void }) {
  const toast = useToast();
  const ws = detail.workspace;
  type Row = { inherit: boolean; value: number };
  const initial = useMemo(() => {
    const rows: Record<QuotaKey, Row> = {} as any;
    for (const d of DIMS) rows[d.key] = { inherit: (ws.inheriting as any)[d.key], value: (ws.quota as any)[d.key] };
    return rows;
  }, [ws]);
  const [rows, setRows] = useState<Record<QuotaKey, Row>>(initial);
  const [planId, setPlanId] = useState<string>(ws.plan_id ?? '');
  // Modo de consumo: «heredar» sigue el del plan; los techos solo cuentan en «ampliable».
  const consumo = ws.consumption;
  const modoInicial: ModoSel = consumo.inherited ? 'heredar' : consumo.mode;
  const techoCpuInicial = consumo.cpuCeilingOwn != null ? String(consumo.cpuCeilingOwn) : '';
  const techoMemInicial = consumo.memoryCeilingMbOwn != null ? String(consumo.memoryCeilingMbOwn) : '';
  const [modo, setModo] = useState<ModoSel>(modoInicial);
  const [techoCpu, setTechoCpu] = useState(techoCpuInicial);
  const [techoMem, setTechoMem] = useState(techoMemInicial);
  // Reparto propuesto, a la espera de que se confirme (o se descarte).
  const [previa, setPrevia] = useState<ConsumoPrevia | null>(null);
  // Tras guardar llega la cuenta recargada: el formulario se alinea con ella.
  // Si no, `dirty` volvía a encenderse solo porque `initial` ya era lo nuevo.
  useEffect(() => {
    setRows(initial);
    setPlanId(ws.plan_id ?? '');
    setModo(modoInicial);
    setTechoCpu(techoCpuInicial);
    setTechoMem(techoMemInicial);
  }, [initial, ws.plan_id, modoInicial, techoCpuInicial, techoMemInicial]);

  const dirty =
    planId !== (ws.plan_id ?? '') ||
    modo !== modoInicial ||
    techoCpu !== techoCpuInicial ||
    techoMem !== techoMemInicial ||
    DIMS.some((d) => rows[d.key].inherit !== initial[d.key].inherit || (!rows[d.key].inherit && rows[d.key].value !== initial[d.key].value));

  const payload = (): Record<string, unknown> => {
    const out: Record<string, unknown> = { planId: planId || null };
    for (const d of DIMS) out[d.key] = rows[d.key].inherit ? null : rows[d.key].value;
    out.consumptionMode = modo === 'heredar' ? null : modo;
    out.cpuCeiling = techoCpu.trim() ? Number(techoCpu) : null;
    out.memoryCeilingMb = techoMem.trim() ? Math.round(Number(techoMem)) : null;
    return out;
  };

  const save = useMutation({
    mutationFn: (forzar: boolean) => api.patch(`/workspaces/${ws.id}`, { ...payload(), ...(forzar ? { forzar: true } : {}) }),
    onSuccess: () => {
      toast('Cuota actualizada', 'ok');
      setPrevia(null);
      onSaved();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Antes de aplicar se pide el reparto: si pone límite a algún servicio, o no
  // se puede aplicar tal cual, se enseña y se confirma. Si no cambia nada en
  // los servicios, se guarda directamente.
  const preparar = useMutation({
    mutationFn: () => {
      const { planId: plan, cpuCores, memoryMb, consumptionMode, cpuCeiling, memoryCeilingMb } = payload();
      return api.post<ConsumoPrevia>(`/workspaces/${ws.id}/consumption/preview`, { planId: plan, cpuCores, memoryMb, consumptionMode, cpuCeiling, memoryCeilingMb });
    },
    onSuccess: (p) => {
      if (p.error || p.requiereForzar || p.reparto?.cambios) setPrevia(p);
      else save.mutate(false);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const descartar = () => {
    setRows(initial);
    setPlanId(ws.plan_id ?? '');
    setModo(modoInicial);
    setTechoCpu(techoCpuInicial);
    setTechoMem(techoMemInicial);
  };

  // Uso real de este momento (otra cosa que lo reservado): se refresca solo.
  const ahora = useQuery({
    queryKey: ['workspace', ws.id, 'usage-now'],
    queryFn: () => api.get<{ available: boolean; cpuCores: number; memoryMb: number; running: number }>(`/workspaces/${ws.id}/usage/now`),
    refetchInterval: 30_000,
  });
  const cap = consumo.cap;
  const usoAhora = (key: QuotaKey): string | null => {
    if (!ahora.data?.available) return null;
    if (key === 'cpuCores') return `${fmtNum(ahora.data.cpuCores)} núcleos`;
    if (key === 'memoryMb') return fmtMb(ahora.data.memoryMb);
    return null;
  };

  const setRow = (key: QuotaKey, patch: Partial<Row>) => setRows((r) => ({ ...r, [key]: { ...r[key], ...patch } }));

  return (
    <div className="flex flex-col gap-5">
      <section className="card p-5">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h2 className="min-w-0 text-base font-semibold">Cuota de recursos</h2>
          {isAdmin && (
            <select
              className="input h-mini w-auto py-0"
              value={planId}
              onChange={(e) => setPlanId(e.target.value)}
              aria-label="Plan de la cuenta"
            >
              {/* Sin plan propio no se cobra ninguno: los límites salen del plan por defecto. */}
              <option value="">Sin plan{!ws.plan_id && ws.plan ? ` (límites de ${ws.plan.name})` : ''}</option>
              {plans.filter((p) => !p.archived || p.id === ws.plan_id).map((p) => (
                <option key={p.id} value={p.id}>Plan {p.name}</option>
              ))}
            </select>
          )}
        </div>
        <p className="mb-4 text-xs text-subtle">
          {isAdmin ? 'Suma de todos los proyectos de la cuenta; los servicios en ejecución aplican el cambio al volver a desplegar.' : 'Suma de todos los proyectos de la cuenta; la define tu proveedor.'}{' '}
          En CPU y memoria, «reservado» es la suma de los límites de los servicios; «uso ahora» es su consumo en este momento.
        </p>

        <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
          {DIMS.map((d) => {
            const row = rows[d.key];
            const used = (ws.allocation as any)[d.alloc] as number;
            // Al heredar, el techo real lo pone el plan (cambia con él): se muestra el
            // valor efectivo actual, no el buffer local (que solo importa al fijar override).
            const effectiveNow = (ws.quota as any)[d.key] as number;
            const ceiling = row.inherit ? effectiveNow : row.value;
            // CPU y RAM: lo de la izquierda es lo RESERVADO (suma de límites de
            // los servicios), no lo que se está usando; el uso real va debajo.
            const esComputo = d.key === 'cpuCores' || d.key === 'memoryMb';
            const uso = usoAhora(d.key);
            const techo = cap ? (d.key === 'cpuCores' ? cap.cpuCores : d.key === 'memoryMb' ? cap.memoryMb : null) : null;
            const notas = esComputo
              ? [
                  uso != null ? `Uso ahora: ${uso}` : null,
                  techo != null && techo > ceiling + 1e-9 ? `Cuota: ${d.fmt(ceiling)} · tope ampliable: ${d.fmt(techo)}` : null,
                ].filter(Boolean).join(' · ')
              : '';
            // En «ampliable» la barra se mide contra el techo: reservar por
            // encima de la cuota está permitido y no es un exceso de asignación.
            const tope = techo != null && techo > ceiling ? techo : ceiling;
            return (
              <div key={d.key}>
                <QuotaMeter
                  label={d.label}
                  icon={d.icon}
                  used={used}
                  ceiling={tope}
                  format={d.fmt}
                  inheriting={row.inherit}
                  usedLabel={esComputo ? 'reservado' : undefined}
                  hint={notas || undefined}
                />
                {isAdmin && (
                  <div className="mt-2 flex items-center gap-2">
                    <div className="flex items-center overflow-hidden rounded-lg border border-line">
                      <button
                        type="button"
                        disabled={row.inherit}
                        onClick={() => setRow(d.key, { value: Math.max(d.min, round2(row.value - d.step)) })}
                        className="press h-8 w-8 text-sub hover:bg-surface2 hover:text-txt disabled:opacity-40"
                      >
                        −
                      </button>
                      <NumberInput
                        disabled={row.inherit}
                        value={ceiling}
                        min={d.min}
                        emptyValue={d.min}
                        onChange={(v) => setRow(d.key, { value: Math.max(d.min, v) })}
                        className="tnum h-8 w-20 border-x border-line bg-bg px-2 text-center text-sm text-txt outline-none disabled:opacity-40"
                      />
                      <button
                        type="button"
                        disabled={row.inherit}
                        onClick={() => setRow(d.key, { value: round2(row.value + d.step) })}
                        className="press h-8 w-8 text-sub hover:bg-surface2 hover:text-txt disabled:opacity-40"
                      >
                        +
                      </button>
                    </div>
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-subtle">
                      {/* Al dejar de heredar, el override arranca desde el valor efectivo actual. */}
                      <input
                        type="checkbox"
                        checked={row.inherit}
                        onChange={(e) => setRow(d.key, e.target.checked ? { inherit: true } : { inherit: false, value: effectiveNow })}
                        className="h-4 w-4 shrink-0 accent-acc"
                      />
                      heredar del plan
                    </label>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Solo en «sin tope»: con tope real no hay servicios sin límite. */}
        {consumo.mode === 'sin_tope' && (ws.allocation.unlimited.cpu > 0 || ws.allocation.unlimited.memory > 0) && (
          <p className="mt-4 rounded-lg border border-warn/25 bg-warn/[.08] px-3 py-2 text-xs text-warn">
            Hay servicios sin límite de recursos: no reservan cuota, pero pueden crecer sin límite. Asígnales CPU/RAM en sus ajustes para acotarlos{isAdmin ? ', o pasa la cuenta a consumo cerrado' : ''}.
          </p>
        )}

        <div className="mt-5 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <h3 className="text-sm font-semibold">Modo de consumo</h3>
            {isAdmin ? (
              <select className="input h-mini w-auto py-0" value={modo} onChange={(e) => setModo(e.target.value as ModoSel)} aria-label="Modo de consumo">
                <option value="heredar">Heredar del plan</option>
                <option value="cerrado">Cerrado</option>
                <option value="ampliable">Ampliable</option>
                <option value="sin_tope">Sin tope</option>
              </select>
            ) : (
              <Chip>{MODO_TXT[consumo.mode]}</Chip>
            )}
          </div>
          <p className="mt-1 text-xs text-subtle">
            {MODO_AYUDA[modo === 'heredar' ? (modoInicial === 'heredar' ? consumo.mode : 'cerrado') : modo]}
            {isAdmin && modo === 'heredar' && ' El modo lo marca el plan de la cuenta.'}
          </p>
          {isAdmin && modo === 'ampliable' && (
            <div className="mt-3 grid max-w-md grid-cols-2 gap-3">
              <Field label="Tope de CPU (núcleos)" hint="Vacío: el del plan o la cuota">
                <input className="input tnum" type="number" inputMode="decimal" min={0.1} step="0.5" value={techoCpu} onChange={(e) => setTechoCpu(e.target.value)} />
              </Field>
              <Field label="Tope de RAM (MB)" hint="Vacío: el del plan o la cuota">
                <input className="input tnum" type="number" inputMode="numeric" min={128} step={256} value={techoMem} onChange={(e) => setTechoMem(e.target.value)} />
              </Field>
            </div>
          )}
          {consumo.mode === 'ampliable' && (
            <p className="mt-2 text-xs text-subtle">
              Exceso que se factura: {consumo.overage.cpu ? 'CPU' : null}
              {consumo.overage.cpu && consumo.overage.memory ? ' y ' : null}
              {consumo.overage.memory ? 'RAM' : null}
              {!consumo.overage.cpu && !consumo.overage.memory ? 'ninguno (sin un producto que lo cobre, la cuenta no pasa de su cuota)' : null}.
            </p>
          )}
        </div>
      </section>

      <section className="card p-5">
        <h2 className="mb-3 text-base font-semibold">Proyectos del cliente</h2>
        {detail.projects.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line bg-bg px-4 py-5 text-center text-xs text-subtle">
            Todavía no hay proyectos en esta cuenta.
          </p>
        ) : (
          <div className="flex flex-col divide-y divide-line">
            {detail.projects.map((p) => (
              <Link key={p.id} to={`/projects/${p.id}`} className="-mx-2 flex items-center justify-between gap-3 rounded-lg px-2 py-2.5 hover:bg-surface2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{p.name}</p>
                  <p className="font-mono text-xs text-subtle">{p.slug}</p>
                </div>
                <span className="shrink-0 text-xs text-subtle tnum">{p.serviceCount === 1 ? '1 servicio' : `${p.serviceCount} servicios`}</span>
              </Link>
            ))}
          </div>
        )}
      </section>

      {/* Fuera de la tarjeta: dentro de ella el `sticky` se pegaba al borde de la
          caja y no al de la ventana, y la barra se perdía al bajar. */}
      {isAdmin && (
        <EditorBar dirty={dirty} saving={save.isPending || preparar.isPending} onSave={() => preparar.mutate()} onDiscard={descartar} saveLabel="Aplicar cuota" />
      )}
      {/* Reparto propuesto: qué límite recibe cada servicio, antes de confirmar. */}
      <ConfirmModal
        open={!!previa}
        onClose={() => setPrevia(null)}
        onConfirm={() => (previa?.error ? setPrevia(null) : save.mutate(!!previa?.requiereForzar))}
        title="Límites de los servicios"
        message={
          previa?.error
            ? 'El cambio no se puede aplicar así.'
            : 'Con el tope activo, todos los servicios tienen límite de CPU y de RAM. Los que no lo tienen reciben este; después se puede cambiar en los ajustes de cada servicio.'
        }
        confirmLabel={previa?.error ? 'Entendido' : previa?.requiereForzar ? 'Aplicar de todos modos' : 'Aplicar'}
        confirmVariant={previa?.requiereForzar && !previa.error ? 'danger' : 'primary'}
        loading={save.isPending}
      >
        {previa?.error && <p className="mt-3 rounded-lg border border-err/25 bg-err/[.08] px-3 py-2 text-xs text-err">{previa.error}</p>}
        {previa?.reparto && previa.reparto.lineas.length > 0 && (
          <div className="mt-3 max-h-72 overflow-auto rounded-lg border border-line">
            <table className="w-full text-left text-xs">
              <thead className="bg-surface2 text-subtle">
                <tr>
                  <th className="px-3 py-2 font-medium">Servicio</th>
                  <th className="px-3 py-2 text-right font-medium">CPU</th>
                  <th className="px-3 py-2 text-right font-medium">RAM</th>
                  <th className="px-3 py-2 text-right font-medium">Usa ahora</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {previa.reparto.lineas.map((l) => (
                  <tr key={l.serviceId} className={l.riesgoRam ? 'bg-err/[.06]' : undefined}>
                    <td className="px-3 py-2">
                      <span className="font-medium text-txt">{l.name}</span>
                      {l.replicas > 1 && <span className="text-subtle"> × {l.replicas}</span>}
                      {l.aviso && <p className="mt-0.5 text-err">{l.aviso}</p>}
                    </td>
                    <td className="tnum px-3 py-2 text-right">
                      {l.cpus > 0 ? `${fmtNum(l.cpus)} ${l.cpus === 1 ? 'núcleo' : 'núcleos'}` : '—'}
                      {l.cpuAsignada && <span className="text-subtle"> nuevo</span>}
                    </td>
                    <td className="tnum px-3 py-2 text-right">
                      {l.memoryMb > 0 ? fmtMb(l.memoryMb) : '—'}
                      {l.memoriaAsignada && <span className="text-subtle"> nuevo</span>}
                    </td>
                    <td className="tnum px-3 py-2 text-right text-subtle">{l.usoMemoriaMb != null ? fmtMb(l.usoMemoriaMb) : 'sin dato'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {previa?.reparto && !previa.error && (
          <p className="mt-2 text-xs text-subtle">
            Suma: {round2(previa.reparto.total.cpuCores)} de {round2(previa.reparto.cap.cpuCores)} núcleos y {fmtMb(previa.reparto.total.memoryMb)} de {fmtMb(previa.reparto.cap.memoryMb)}.
            {previa.requiereForzar && ' Los servicios marcados pueden detenerse por falta de memoria al aplicar el límite.'}
          </p>
        )}
      </ConfirmModal>
    </div>
  );
}

// ---------------- Módulos ----------------

function ModulosTab({ detail, isAdmin, modules, onSaved }: { detail: Detail; isAdmin: boolean; modules: ModuleDef[]; onSaved: () => void }) {
  const toast = useToast();
  const ws = detail.workspace;
  const [granted, setGranted] = useState<Set<string>>(new Set(ws.modules.granted));
  const [disabled, setDisabled] = useState<Set<string>>(new Set(ws.modules.disabled));

  const dirtyGrant = isAdmin && !sameSet(granted, new Set(ws.modules.granted));
  const dirtyDisabled = !sameSet(disabled, new Set(ws.modules.disabled));

  const saveGrant = useMutation({
    mutationFn: () => api.patch(`/workspaces/${ws.id}`, { modules: [...granted] }),
    onSuccess: () => { toast('Módulos concedidos actualizados', 'ok'); onSaved(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const saveDisabled = useMutation({
    mutationFn: () => api.patch(`/workspaces/${ws.id}/modules`, { disabled: [...disabled] }),
    onSuccess: () => { toast('Módulos actualizados', 'ok'); onSaved(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const groups = useMemo(() => {
    const map = new Map<string, ModuleDef[]>();
    for (const m of modules) map.set(m.group, [...(map.get(m.group) ?? []), m]);
    return [...map.entries()];
  }, [modules]);

  return (
    <div className="flex flex-col gap-5">
      <section className="card p-5">
        <h2 className="text-base font-semibold">Módulos</h2>
        <p className="mt-1 text-xs text-subtle">
          {isAdmin
            ? 'Concede o retira módulos; el cliente solo puede desactivar los concedidos.'
            : 'Activa o desactiva los módulos incluidos en tu plan.'}
        </p>
        <div className="mt-4 flex flex-col gap-5">
          {groups.map(([group, mods]) => (
            <div key={group}>
              <p className="mb-2 eyebrow text-subtle">{group}</p>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {mods.map((m) => {
                  const isGranted = granted.has(m.key);
                  const isDisabled = disabled.has(m.key);
                  const effective = isGranted && !isDisabled;
                  // Admin controla la concesión; el propietario, el acotado sobre lo concedido.
                  const checked = isAdmin ? isGranted : effective;
                  const toggle = () => {
                    if (isAdmin) {
                      setGranted((s) => toggleSet(s, m.key));
                    } else {
                      if (!isGranted) return; // no puede activar lo no concedido
                      setDisabled((s) => toggleSet(s, m.key, /* add when */ effective));
                    }
                  };
                  const locked = !isAdmin && !isGranted;
                  return (
                    <button
                      key={m.key}
                      type="button"
                      onClick={toggle}
                      disabled={locked}
                      className={cx(
                        'flex items-start gap-3 rounded-xl border px-3.5 py-3 text-left transition-colors',
                        checked ? 'border-acc/55 bg-acc/[.08]' : 'border-line bg-bg hover:border-subtle',
                        locked && 'opacity-45',
                      )}
                    >
                      <span
                        className={cx(
                          'mt-0.5 flex h-[1.125rem] w-8 shrink-0 items-center rounded-full p-0.5 transition-colors',
                          checked ? 'bg-acc' : 'bg-surface2',
                        )}
                      >
                        <span className={cx('h-3.5 w-3.5 rounded-full transition-transform', checked ? 'translate-x-3.5 bg-bg' : 'bg-sub')} />
                      </span>
                      <span className="min-w-0">
                        <span className="flex items-center gap-2 text-sm font-semibold">
                          {m.label}
                          {isAdmin && isGranted && isDisabled && (
                            <span className="rounded-md border border-warn/25 bg-warn/10 px-1.5 py-px text-micro font-medium text-warn">acotado por el cliente</span>
                          )}
                          {locked && <span className="rounded-md border border-line bg-surface2 px-1.5 py-px text-micro text-subtle">no incluido</span>}
                        </span>
                        <span className="mt-0.5 block text-xs leading-snug text-subtle">{m.description}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        {(dirtyGrant || dirtyDisabled) && (
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => { setGranted(new Set(ws.modules.granted)); setDisabled(new Set(ws.modules.disabled)); }}>
              Descartar
            </Button>
            {isAdmin && dirtyGrant && (
              <Button size="sm" loading={saveGrant.isPending} onClick={() => saveGrant.mutate()}>
                Guardar concesión
              </Button>
            )}
            {dirtyDisabled && (
              <Button size="sm" variant={dirtyGrant ? 'secondary' : 'primary'} loading={saveDisabled.isPending} onClick={() => saveDisabled.mutate()}>
                {isAdmin ? 'Guardar acotado' : 'Guardar cambios'}
              </Button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function toggleSet(set: Set<string>, key: string, addWhen?: boolean): Set<string> {
  const next = new Set(set);
  const shouldAdd = addWhen === undefined ? !next.has(key) : addWhen;
  if (shouldAdd) next.add(key);
  else next.delete(key);
  return next;
}
function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

// ---------------- Usuarios ----------------

interface MemberDraft {
  id?: string;
  email: string;
  password: string;
  role: UserRole;
  projectIds: string[];
}

function UsuariosTab({ detail, isAdmin, onSaved }: { detail: Detail; isAdmin: boolean; onSaved: () => void }) {
  const toast = useToast();
  const ws = detail.workspace;
  const [draft, setDraft] = useState<MemberDraft | null>(null);
  const [toDelete, setToDelete] = useState<WorkspaceMember | null>(null);
  const isEdit = !!draft?.id;

  const save = useMutation({
    mutationFn: () => {
      const d = draft!;
      const projectIds = d.role === 'member' ? d.projectIds : [];
      if (d.id) {
        return api.patch(`/workspaces/${ws.id}/members/${d.id}`, {
          ...(isAdmin ? { role: d.role } : {}),
          projectIds,
          ...(d.password ? { password: d.password } : {}),
        });
      }
      return api.post(`/workspaces/${ws.id}/members`, { email: d.email.trim(), password: d.password, role: d.role, projectIds });
    },
    onSuccess: () => { toast(isEdit ? 'Usuario actualizado' : 'Usuario creado', 'ok'); setDraft(null); onSaved(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/workspaces/${ws.id}/members/${id}`),
    onSuccess: () => { toast('Usuario eliminado', 'ok'); setToDelete(null); onSaved(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Mover a otra cuenta (solo administrador): es la misma operación que en
  // «Usuarios», por la ruta de usuarios de la plataforma; aquí solo se ofrece
  // desde la ficha de la cuenta de origen.
  const queryClient = useQueryClient();
  const [toMove, setToMove] = useState<WorkspaceMember | null>(null);
  const [moveTarget, setMoveTarget] = useState('');
  const workspaces = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => api.get<{ workspaces: Workspace[] }>('/workspaces'),
    enabled: isAdmin,
  });
  const otherWorkspaces = useMemo(
    () => (workspaces.data?.workspaces ?? []).filter((w) => w.id !== ws.id).sort((a, b) => a.name.localeCompare(b.name, 'es')),
    [workspaces.data?.workspaces, ws.id],
  );
  const move = useMutation({
    mutationFn: () => api.patch(`/users/${toMove!.id}`, { workspaceId: moveTarget }),
    onSuccess: () => {
      toast(`Usuario movido a «${otherWorkspaces.find((w) => w.id === moveTarget)?.name ?? 'la otra cuenta'}»`, 'ok');
      setToMove(null);
      setMoveTarget('');
      // La cuenta de destino cambia de recuento de usuarios.
      queryClient.invalidateQueries({ queryKey: ['workspace', moveTarget] });
      queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      onSaved();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const projectName = (id: string) => detail.projects.find((p) => p.id === id)?.name ?? id;
  const toggleProject = (id: string) =>
    setDraft((d) => (d ? { ...d, projectIds: d.projectIds.includes(id) ? d.projectIds.filter((p) => p !== id) : [...d.projectIds, id] } : d));
  const enlace = useEnlaceContrasena(ws.id, isAdmin);
  // Copia ordenada: los datos de react-query no se mutan.
  const members = useMemo(() => [...detail.members].sort((a, b) => a.email.localeCompare(b.email, 'es')), [detail.members]);

  return (
    <section className="card">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Usuarios de la cuenta</h2>
          <p className="mt-0.5 text-xs text-subtle">
            {ws.allocation.members} de {ws.quota.maxMembers}
          </p>
        </div>
        <Button size="sm" onClick={() => setDraft({ email: '', password: '', role: 'member', projectIds: [] })}>
          <Plus size={13} /> Nuevo usuario
        </Button>
      </div>
      {members.length === 0 ? (
        <p className="px-4 py-8 text-center text-xs text-subtle">No hay usuarios. Crea uno para dar acceso a esta cuenta.</p>
      ) : (
        members.map((m, i) => (
          <div key={m.id} className={cx('flex items-center gap-2 py-2.5 pl-4 pr-2', i > 0 && 'border-t border-line')}>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium [overflow-wrap:anywhere]">{m.email}</p>
              <p className="mt-0.5 text-xs text-subtle">
                <EnLinea
                  datos={[
                    m.role === 'owner' ? 'Propietario' : 'Miembro',
                    // Un propietario entra en todos los proyectos: solo se dice de quien tiene unos cuantos.
                    m.role !== 'owner' && (m.projectIds.length === 0 ? 'sin proyectos' : m.projectIds.map(projectName).join(', ')),
                    `alta ${timeAgo(m.created_at)}`,
                  ]}
                />
              </p>
            </div>
            <MenuFila
              de={m.email}
              acciones={[
                { texto: 'Editar', icono: <Pencil size={14} />, onClick: () => setDraft({ id: m.id, email: m.email, password: '', role: m.role, projectIds: m.projectIds }) },
                ...(enlace.puede(m) ? [{ texto: 'Enviar enlace de contraseña', icono: <MailCheck size={14} />, onClick: () => enlace.enviar(m), disabled: enlace.enviandoA === m.id }] : []),
                ...(isAdmin ? [{ texto: 'Mover a otra cuenta', icono: <ArrowRightLeft size={14} />, onClick: () => { setMoveTarget(''); setToMove(m); } }] : []),
                { texto: 'Eliminar', icono: <Trash2 size={14} />, onClick: () => setToDelete(m), peligro: true },
              ]}
            />
          </div>
        ))
      )}

      <Modal open={!!draft} onClose={() => setDraft(null)} title={isEdit ? `Editar ${draft?.email}` : 'Nuevo usuario'}>
        {draft && (
          <div className="flex flex-col gap-3.5">
            {!isEdit && (
              <Field label="Correo electrónico">
                <input className="input" type="email" autoComplete="email" autoCapitalize="none" value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} autoFocus />
              </Field>
            )}
            <Field label={isEdit ? 'Nueva contraseña' : 'Contraseña'} hint={isEdit ? 'Si se deja vacío, la contraseña no cambia' : 'Mínimo 8 caracteres'}>
              <input className="input" type="password" value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} />
            </Field>
            {isAdmin && (
              <Field label="Rol" group>
                <div className="grid grid-cols-2 gap-2">
                  {(['member', 'owner'] as const).map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setDraft({ ...draft, role: r })}
                      className={cx('rounded-lg border px-3 py-2.5 text-left transition-colors', draft.role === r ? 'border-acc bg-acc/[.10]' : 'border-line bg-bg hover:border-subtle')}
                    >
                      <p className="text-sm font-semibold">{r === 'owner' ? 'Propietario' : 'Miembro'}</p>
                      <p className="mt-0.5 text-xs leading-snug text-subtle">
                        {r === 'owner' ? 'Gestiona la cuenta y sus proyectos' : 'Acceso a los proyectos que se le asignen'}
                      </p>
                    </button>
                  ))}
                </div>
              </Field>
            )}
            {draft.role === 'member' && (
              <Field group label="Proyectos con acceso" hint={detail.projects.length ? undefined : 'Todavía no hay proyectos en la cuenta'}>
                <div className="flex max-h-44 flex-col gap-1 overflow-y-auto rounded-lg border border-line bg-bg p-2">
                  {detail.projects.map((p) => (
                    <label key={p.id} className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-surface2">
                      <input type="checkbox" checked={draft.projectIds.includes(p.id)} onChange={() => toggleProject(p.id)} className="h-4 w-4 shrink-0 accent-acc" />
                      <span className="min-w-0 flex-1 truncate text-sm">{p.name}</span>
                    </label>
                  ))}
                </div>
              </Field>
            )}
            <div className="mt-1.5 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setDraft(null)}>Cancelar</Button>
              <Button
                onClick={() => save.mutate()}
                loading={save.isPending}
                disabled={isEdit ? !!draft.password && draft.password.length < 8 : !draft.email.trim() || draft.password.length < 8}
              >
                {isEdit ? 'Guardar' : 'Crear usuario'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => toDelete && remove.mutate(toDelete.id)}
        title="Eliminar usuario"
        message={`«${toDelete?.email}» perderá el acceso de inmediato. Sus proyectos y servicios no se modifican.`}
        loading={remove.isPending}
      />

      <Modal open={!!toMove} onClose={() => setToMove(null)} title={`Mover ${toMove?.email ?? ''} a otra cuenta`}>
        {toMove && (
          <div className="flex flex-col gap-3.5">
            <Field
              label="Cuenta de destino"
              hint={
                otherWorkspaces.length
                  ? 'El usuario conserva su rol y su contraseña. Sus proyectos asignados se retiran: pertenecen a esta cuenta.'
                  : 'No hay otras cuentas a las que mover el usuario.'
              }
            >
              <select className="input" value={moveTarget} onChange={(e) => setMoveTarget(e.target.value)} disabled={workspaces.isLoading}>
                <option value="">Selecciona una cuenta</option>
                {otherWorkspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </Field>
            <div className="mt-1.5 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setToMove(null)}>Cancelar</Button>
              <Button onClick={() => move.mutate()} loading={move.isPending} disabled={!moveTarget}>
                Mover usuario
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}

// ---------------- Uso e insights ----------------

function trendPct(vals: number[]): number | null {
  if (vals.length < 4) return null;
  const half = Math.floor(vals.length / 2);
  const first = vals.slice(0, half).reduce((a, b) => a + b, 0);
  const last = vals.slice(half).reduce((a, b) => a + b, 0);
  if (first <= 0) return last > 0 ? 100 : null;
  return Math.round(((last - first) / first) * 100);
}

function Insight({ label, value, unit, trend, hint }: { label: string; value: string; unit?: string; trend?: number | null; hint?: string }) {
  return (
    <div className="rounded-xl border border-line bg-bg px-4 py-3">
      <p className="text-xs text-subtle">{label}</p>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="tnum text-xl font-semibold leading-none">{value}</span>
        {unit && <span className="text-xs text-subtle">{unit}</span>}
        {trend != null && trend !== 0 && (
          <span className={cx('ml-auto flex items-center gap-0.5 text-xs font-medium', trend > 0 ? 'text-warn' : 'text-ok')}>
            {trend > 0 ? <TrendingUp size={12} /> : <TrendingDown size={12} />}
            {fmtPct(Math.abs(trend))}
          </span>
        )}
      </div>
      {hint && <p className="mt-1 text-micro leading-snug text-subtle">{hint}</p>}
    </div>
  );
}

const DAY_RANGES = [
  { days: 7, label: '7 días' },
  { days: 30, label: '30 días' },
  { days: 90, label: '90 días' },
];

function UsoTab({ detail }: { detail: Detail }) {
  const ws = detail.workspace;
  const [days, setDays] = useState(30);
  const usage = useQuery({ queryKey: ['ws-usage-series', ws.id, days], queryFn: () => api.get<UsageSeries>(`/workspaces/${ws.id}/usage/series?days=${days}`) });
  const data = usage.data;
  const series = data?.series ?? [];
  const cpuTotal = series.reduce((a, p) => a + p.cpuCoreHours, 0);
  const ramTotal = series.reduce((a, p) => a + p.ramGbHours, 0);
  const reservedCpuH = ws.quota.cpuCores * days * 24;
  const util = reservedCpuH > 0 ? Math.round((cpuTotal / reservedCpuH) * 100) : 0;
  const cpuTrend = trendPct(series.map((p) => p.cpuCoreHours));
  const ramTrend = trendPct(series.map((p) => p.ramGbHours));
  const monthlyCpu = days > 0 ? (cpuTotal / days) * 30 : 0;
  const labelFor = (t: number) => fmtAxisTime(t, days * 24);
  // De mayor a menor consumo: la lista es un ranking, no un listado. Copia
  // ordenada para no mutar la caché de react-query.
  const byProject = useMemo(() => [...(data?.byProject ?? [])].sort((a, b) => b.cpuCoreHours - a.cpuCoreHours), [data?.byProject]);
  const maxProj = Math.max(1e-9, ...byProject.map((p) => p.cpuCoreHours));

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex min-w-0 items-center gap-1.5 text-sm text-sub">
          <Gauge size={15} className="shrink-0 text-acc-soft" /> Consumo de la cuenta
        </p>
        <Segmented size="sm" label="Periodo" options={DAY_RANGES.map((r) => ({ key: r.days, label: r.label }))} value={days} onChange={setDays} />
      </div>

      {usage.isLoading ? (
        <Skeleton className="h-48 w-full" />
      ) : usage.isError ? (
        <div className="card">
          <ErrorState
            title="No se ha podido cargar el consumo"
            error={usage.error}
            onRetry={() => usage.refetch()}
            retrying={usage.isFetching}
          />
        </div>
      ) : (
        <>
          <p className="text-xs text-subtle">{AYUDA_NUCLEO_H} GB·h es la medida equivalente para la memoria: 1 GB ocupado durante 1 hora.</p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Insight label="CPU acumulada" value={fmtNum(cpuTotal, 1)} unit="núcleo·h" trend={cpuTrend} />
            <Insight label="Memoria acumulada" value={fmtNum(ramTotal, 1)} unit="GB·h" trend={ramTrend} />
            <Insight label="Utilización de CPU" value={fmtPct(util)} hint={`de la cuota (${fmtNum(ws.quota.cpuCores)} núcleos)`} />
            <Insight label="Estimación mensual" value={fmtNum(monthlyCpu, 1)} unit="núcleo·h/mes" hint="Al ritmo de consumo actual" />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Suspense fallback={<><Skeleton className="h-56 w-full" /><Skeleton className="h-56 w-full" /></>}>
              <UsageBars title="CPU consumida (núcleo·h)" points={series.map((p) => ({ t: p.t, value: p.cpuCoreHours }))} color="var(--color-chart-1)" format={(v) => fmtNum(v, 1)} labelFor={labelFor} />
              <UsageBars title="Memoria consumida (GB·h)" points={series.map((p) => ({ t: p.t, value: p.ramGbHours }))} color="var(--color-chart-2)" format={(v) => fmtNum(v, 1)} labelFor={labelFor} />
            </Suspense>
          </div>

          <section className="card p-5">
            <h2 className="mb-3 text-base font-semibold">Proyectos por consumo de CPU</h2>
            {byProject.length === 0 ? (
              <p className="rounded-lg border border-dashed border-line bg-bg px-4 py-5 text-center text-xs text-subtle">
                Todavía no hay datos de consumo por proyecto (se requiere histórico del monitor).
              </p>
            ) : (
              <div className="flex flex-col gap-2.5">
                {byProject.map((p) => (
                  <div key={p.projectId} className="flex items-center gap-3">
                    <span className="w-24 shrink-0 truncate text-sm sm:w-36">{p.name}</span>
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface2">
                      <div className="h-full w-full origin-left rounded-full bg-acc transition-transform duration-500" style={{ transform: `scaleX(${Math.min(1, Math.max(0, p.cpuCoreHours / maxProj))})` }} />
                    </div>
                    <span className="w-24 shrink-0 text-right text-xs tnum text-sub">{fmtNum(p.cpuCoreHours, 1)} núcleo·h</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

// ---------------- Facturación ----------------

/**
 * El estado de una factura para quien la lee: quien la cobra la ve «Cobrada»; el
 * cliente, «Pagada» y, mientras falte, «Pendiente de pago».
 */
function estadoDeFactura(inv: Invoice, isAdmin: boolean): { label: string; tone: Tone } {
  if (inv.status === 'draft') return { label: 'Borrador', tone: 'neutral' };
  if (inv.status === 'void') return { label: 'Anulada', tone: 'neutral' };
  if (inv.status === 'paid') return { label: isAdmin ? 'Cobrada' : 'Pagada', tone: 'ok' };
  if (inv.invoice_type === 'rectificativa' && inv.total_cents <= 0) return { label: 'Abono', tone: 'neutral' };
  if (inv.overdue) return { label: 'Vencida', tone: 'err' };
  if (isAdmin) return { label: 'Emitida', tone: venceEnBreve(inv.effective_due_at) ? 'warn' : 'info' };
  if (inv.pending_cents === 0) return { label: 'Sin importe pendiente', tone: 'ok' };
  return { label: 'Pendiente de pago', tone: 'warn' };
}

/**
 * Historial de plan por tramos. Explica por qué una factura reparte el mes entre
 * dos planes: cada tramo se cobra por los días servidos a su propio precio. Solo
 * se pinta si ha habido algún cambio (con un único tramo no aporta nada).
 */
function HistorialPlan({ detail }: { detail: Detail }) {
  const tramos = detail.planHistory ?? [];
  if (tramos.length < 2) return null;
  const ancla = detail.workspace.last_billed_period_end;
  return (
    <section className="card overflow-hidden">
      <h2 className="border-b border-line px-4 py-2.5 eyebrow text-subtle">Historial de plan</h2>
      {tramos.map((t, i) => (
        <div key={t.id} className={cx('flex flex-wrap items-baseline gap-x-2 px-4 py-2.5 text-sm', i > 0 && 'border-t border-line')}>
          <span className="font-medium">{t.planName ?? 'Sin plan'}</span>
          {t.priceCents != null && t.currency && (
            <span className="text-xs text-sub">{fmtMoney(t.priceCents, t.currency)}/{t.interval === 'yearly' ? 'año' : 'mes'}</span>
          )}
          {t.to === null && <span className="rounded-md border border-ok/25 bg-ok/10 px-1.5 py-0.5 text-micro font-medium text-ok">vigente</span>}
          <span className="ml-auto text-xs text-subtle">
            {fmtDate(t.from)} → {t.to === null ? 'actualidad' : fmtDate(t.to)}
          </span>
        </div>
      ))}
      <p className="border-t border-line px-4 py-2 text-xs text-subtle">
        Cada tramo se factura por los días servidos a su propio precio.
        {ancla != null && ` Facturado hasta el ${fmtDate(ancla)}.`}
      </p>
    </section>
  );
}

function FacturacionTab({ detail, isAdmin, onSaved }: { detail: Detail; isAdmin: boolean; onSaved: () => void }) {
  const toast = useToast();
  const ws = detail.workspace;
  const queryClient = useQueryClient();
  const usage = useQuery({ queryKey: ['ws-usage', ws.id], queryFn: () => api.get<WorkspaceUsage>(`/workspaces/${ws.id}/usage?days=30`) });
  const invoicesQ = useQuery({ queryKey: ['ws-invoices', ws.id], queryFn: () => api.get<InvoicesResponse>(`/workspaces/${ws.id}/invoices`) });
  const data = invoicesQ.data;
  const [editing, setEditing] = useState<Invoice | null>(null);
  const [viewing, setViewing] = useState<Invoice | null>(null);
  const [rectifying, setRectifying] = useState<Invoice | null>(null);
  // Emitir y marcar como cobrada son irreversibles: se confirman en un modal propio en
  // vez de con `window.confirm`, que en móvil sale como diálogo del sistema.
  const [confirming, setConfirming] = useState<{ inv: Invoice; status: 'issued' | 'paid' } | null>(null);
  const [cobrado, setCobrado] = useState(0);
  // Borrar un borrador también se confirma: la papelera está pegada a «Emitir» y
  // un toque de más en móvil se llevaba el trabajo de revisar las líneas.
  const [deleting, setDeleting] = useState<Invoice | null>(null);
  // Qué pasa con el periodo de un borrador del ciclo al eliminarlo.
  const [periodo, setPeriodo] = useState<'recalcular' | 'no_facturar'>('recalcular');
  const [motivo, setMotivo] = useState('');

  // Generar, anular o borrar una factura mueve también los CARGOS PUNTUALES (pasan
  // a facturados o vuelven a pendientes), así que hay que refrescar las dos listas:
  // si no, «Servicios contratados» sigue ofreciendo eliminar un cargo ya facturado.
  // Y toca la propia cuenta: generar o borrar mueve «facturado hasta» (que pinta
  // el historial de plan) y cobrar levanta la morosidad, así que se recarga con
  // sus avisos; si no, el aviso de impago seguía en rojo con la factura ya pagada.
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['ws-invoices', ws.id] });
    queryClient.invalidateQueries({ queryKey: ['ws-subs', ws.id] });
    queryClient.invalidateQueries({ queryKey: ['ws-alerts', ws.id] });
    onSaved();
  };

  const email = useMutation({
    mutationFn: (id: string) => api.post(`/invoices/${id}/email`),
    onSuccess: () => toast('Factura enviada al cliente', 'ok'),
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const generate = useMutation({
    mutationFn: () => api.post(`/workspaces/${ws.id}/invoices/generate`),
    onSuccess: () => { toast('Factura del ciclo generada', 'ok'); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) => api.patch(`/invoices/${id}`, { status, ...(status === 'paid' && cobrado > 0 ? { paidCents: cobrado } : {}) }),
    onSuccess: () => { toast('Factura actualizada', 'ok'); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/invoices/${id}${periodo === 'no_facturar' ? `?periodo=no_facturar&motivo=${motivo}` : ''}`),
    onSuccess: () => { toast('Factura eliminada', 'ok'); setDeleting(null); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const volverAFacturar = useMutation({
    mutationFn: (start: number) => api.del<{ warning: string | null }>(`/workspaces/${ws.id}/skipped-periods/${start}`),
    onSuccess: (r) => { toast(r.warning ?? 'El periodo se vuelve a facturar', r.warning ? 'err' : 'ok'); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const stripeLink = useMutation({
    mutationFn: (id: string) => api.post<{ url: string }>(`/invoices/${id}/stripe-link`),
    onSuccess: (res) => {
      // Tras un await ya no hay gesto del usuario y el navegador suele bloquear
      // la pestaña nueva: se intenta, y el aviso lleva el enlace por si no abre.
      const win = window.open(res.url, '_blank', 'noopener');
      toast('Enlace de pago de Stripe creado', 'ok', win ? undefined : { action: { label: 'Abrir enlace', onClick: () => window.open(res.url, '_blank', 'noopener') } });
      invalidate();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Emitir es un acto legal IRREVERSIBLE: numera la factura en la serie y la congela. A partir de ahí
  // solo se corrige con una rectificativa, así que se confirma antes.
  const emitir = (inv: Invoice) => setConfirming({ inv, status: 'issued' });
  // «Cobrada» es un estado terminal: no admite vuelta atrás.
  const marcarCobrada = (inv: Invoice) => {
    setCobrado(importesDeCobro(inv)[0]);
    setConfirming({ inv, status: 'paid' });
  };

  const alertsQ = useQuery({ queryKey: ['ws-alerts', ws.id], queryFn: () => api.get<{ alerts: WorkspaceAlert[] }>(`/workspaces/${ws.id}/alerts`) });
  const u = usage.data;
  const alerts = alertsQ.data?.alerts ?? [];
  const dunLabel = ws.dunning_stage >= 3 ? 'Cuenta cancelada por impago' : ws.dunning_stage === 2 ? 'Servicio suspendido por impago' : ws.dunning_stage === 1 ? 'Factura vencida' : null;
  return (
    <div className="flex flex-col gap-5">
      {isAdmin && !!ws.billing_exempt && (
        <p className="rounded-xl border border-line px-4 py-2.5 text-sm">
          <span className="font-semibold">Sin facturación.</span> <span className="text-sub">No se generan facturas automáticas de esta cuenta.</span>
        </p>
      )}
      {dunLabel && (
        <p className={cx('rounded-xl border px-4 py-2.5 text-sm', ws.dunning_stage >= 2 ? 'border-err/40 bg-err/[.10] text-err' : 'border-warn/40 bg-warn/[.10] text-warn')}>
          <span className="font-semibold">{dunLabel}.</span>{' '}
          <span className="text-sub">{ws.dunning_stage >= 2 ? 'Se reactivará automáticamente al cobrarse las facturas pendientes.' : ws.overdue_notice_issue ? 'El servicio sigue activo.' : 'Se ha enviado un recordatorio; el servicio se suspenderá si no se realiza el pago.'}</span>
        </p>
      )}
      {isAdmin && ws.overdue_notice_issue && <AvisoDevuelto workspaceId={ws.id} etapa={ws.dunning_stage} motivo={ws.overdue_notice_issue} onChanged={invalidate} />}
      {alerts.length > 0 && (
        <section className="card overflow-hidden">
          <h2 className="border-b border-line px-4 py-2.5 eyebrow text-subtle">Avisos de la cuenta</h2>
          {alerts.slice(0, 5).map((a, i) => (
            <div key={a.id} className={cx('px-4 py-2.5', i > 0 && 'border-t border-line')}>
              <div className="flex items-baseline gap-2">
                <span className={cx('h-1.5 w-1.5 shrink-0 -translate-y-px rounded-full', a.severity === 'critical' || a.severity === 'serious' ? 'bg-err' : a.severity === 'warning' ? 'bg-warn' : 'bg-info')} />
                <span className="min-w-0 text-sm font-medium">{a.title}</span>
                <span className="ml-auto shrink-0 text-xs text-subtle">{timeAgo(a.ts)}</span>
              </div>
              <p className="mt-0.5 pl-3.5 text-xs text-sub">{a.message}</p>
            </div>
          ))}
        </section>
      )}
      <section className="card p-5">
        <h2 className="text-base font-semibold">Uso de los últimos 30 días</h2>
        <p className="mb-3 mt-1 text-xs text-subtle">{AYUDA_NUCLEO_H}</p>
        {usage.isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="CPU" value={u ? fmtNum(u.cpuCoreHours) : '—'} unit="núcleo·h" />
            <Stat label="Memoria" value={u ? fmtNum(u.ramGbHours) : '—'} unit="GB·h" />
            <Stat label="Pico CPU" value={u ? fmtNum(u.cpuMaxCores) : '—'} unit="núcleos" />
            <Stat label="Pico disco" value={u ? fmtNum(u.diskMaxGb) : '—'} unit="GB" />
          </div>
        )}
        <p className="mt-3 text-xs text-subtle">
          Plan {ws.plan && ws.plan_id ? `${ws.plan.name} · ${ws.plan.price_cents === 0 ? 'sin coste' : `${fmtMoney(ws.plan.price_cents, ws.plan.currency)}/${ws.plan.interval === 'yearly' ? 'año' : 'mes'}`}` : 'sin asignar'}. El consumo que exceda el uso incluido se tarifica en la factura.
        </p>
      </section>

      <HistorialPlan detail={detail} />

      <section className="card">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3">
          <h2 className="min-w-0 text-base font-semibold">Facturas</h2>
          {isAdmin && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => setEditing(EMPTY_INVOICE(ws.id, ws.plan?.currency ?? 'EUR'))}>
                <Plus size={13} /> A medida
              </Button>
              <Button size="sm" loading={generate.isPending} onClick={() => generate.mutate()}>
                <Receipt size={13} /> Generar ciclo
              </Button>
            </div>
          )}
        </div>
        {invoicesQ.isLoading ? (
          <div className="flex flex-col gap-3 p-4">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : invoicesQ.isError ? (
          <ErrorState
            compact
            title="No se han podido cargar las facturas"
            error={invoicesQ.error}
            onRetry={() => invoicesQ.refetch()}
            retrying={invoicesQ.isFetching}
          />
        ) : (data?.invoices ?? []).length === 0 ? (
          <EmptyState
            compact
            title="Todavía no hay facturas"
            description={isAdmin ? 'Genera la factura del ciclo o crea una a medida.' : 'Las facturas de tu cuenta se mostrarán aquí.'}
          />
        ) : (
          data!.invoices.map((inv, i) => (
            // La fila entera abre la factura: el botón es su número, y su zona ocupa toda la fila.
            <div
              key={inv.id}
              className={cx(
                'relative grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 py-2.5 pl-4 pr-2 transition-colors duration-[--dur-1] last:rounded-b-xl hover:bg-surface2/60',
                i > 0 && 'border-t border-line',
              )}
            >
              <div className="min-w-0">
                <button type="button" onClick={() => setViewing(inv)} className="rounded text-left text-sm font-medium after:absolute after:inset-0">
                  {inv.number ?? 'Borrador'}
                </button>
                <p className="mt-0.5 text-xs text-subtle">
                  <EnLinea
                    datos={[
                      // Un borrador ya lo dice donde iría su número.
                      inv.number && <StatusBadge {...estadoDeFactura(inv, isAdmin)} />,
                      `${inv.invoice_type === 'rectificativa' ? 'Rectificativa: ' : ''}${periodoDe(inv)}`,
                      // !== 0: en una rectificativa el IVA y el IRPF son NEGATIVOS y con «> 0» desaparecían de la línea.
                      inv.tax_cents !== 0 && `IVA ${fmtMoney(inv.tax_cents, inv.currency)}`,
                      inv.irpf_cents !== 0 && `IRPF ${inv.irpf_cents > 0 ? '−' : '+'}${fmtMoney(Math.abs(inv.irpf_cents), inv.currency)}`,
                      inv.paid_at ? `${isAdmin ? 'cobrada' : 'pagada'} ${timeAgo(inv.paid_at)}` : inv.issued_at && `emitida ${timeAgo(inv.issued_at)}`,
                    ]}
                  />
                </p>
              </div>
              <span className={cx('whitespace-nowrap text-sm font-semibold tnum', inv.status === 'void' && 'text-subtle line-through')}>{fmtMoney(inv.total_cents, inv.currency)}</span>
              <div className="relative flex items-center gap-1">
                {isAdmin && inv.status === 'draft' && (
                  <Button size="sm" variant="secondary" className="max-sm:hidden" onClick={() => emitir(inv)}>
                    Emitir
                  </Button>
                )}
                {isAdmin && inv.status === 'issued' && (
                  <Button size="sm" variant="secondary" className="max-sm:hidden" onClick={() => marcarCobrada(inv)}>
                    Marcar como cobrada
                  </Button>
                )}
                {/* La factura en PDF la descarga TAMBIÉN el cliente: es suya. Lo demás
                    (cobrar, emitir, rectificar) es del administrador. */}
                {isAdmin ? (
                  <MenuFila
                    de={inv.number ? `la factura ${inv.number}` : 'este borrador'}
                    acciones={[
                      ...(inv.status === 'draft'
                        ? [
                            { texto: 'Emitir', icono: <FileCheck size={14} />, onClick: () => emitir(inv), soloMovil: true },
                            // Una factura emitida es inmutable: solo se editan y se borran los borradores.
                            { texto: 'Editar líneas', icono: <Pencil size={14} />, onClick: () => setEditing(inv) },
                          ]
                        : []),
                      ...(inv.status === 'issued' ? [{ texto: 'Marcar como cobrada', icono: <Check size={14} />, onClick: () => marcarCobrada(inv), soloMovil: true }] : []),
                      ...(inv.status === 'issued' || inv.status === 'paid'
                        ? [{ texto: 'Enviar por correo al cliente', icono: <Send size={14} />, onClick: () => email.mutate(inv.id), disabled: email.isPending }]
                        : []),
                      ...(data?.stripeEnabled && inv.status !== 'paid' && inv.status !== 'void' && inv.total_cents > 0
                        ? [{ texto: 'Crear enlace de pago', icono: <CreditCard size={14} />, onClick: () => stripeLink.mutate(inv.id), disabled: stripeLink.isPending }]
                        : []),
                      { texto: 'Descargar PDF', icono: <Download size={14} />, onClick: () => descargar(`/api/invoices/${inv.id}/pdf`) },
                      // Una factura emitida no se edita: se corrige con una rectificativa.
                      ...((inv.status === 'issued' || inv.status === 'paid') && inv.invoice_type !== 'rectificativa'
                        ? [{ texto: 'Emitir rectificativa', icono: <Undo2 size={14} />, onClick: () => setRectifying(inv) }]
                        : []),
                      ...(inv.status === 'draft' ? [{ texto: 'Eliminar borrador', icono: <Trash2 size={14} />, onClick: () => { setPeriodo('recalcular'); setMotivo(''); setDeleting(inv); }, peligro: true }] : []),
                    ]}
                  />
                ) : (
                  <a
                    href={`/api/invoices/${inv.id}/pdf`}
                    download
                    className="inline-flex rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5"
                    title="Descargar la factura en PDF"
                    aria-label="Descargar la factura en PDF"
                  >
                    <Download size={14} />
                  </a>
                )}
              </div>
            </div>
          ))
        )}
      </section>

      {isAdmin && !!data?.skipped?.length && (
        <section className="card p-4">
          <h2 className="mb-2 text-sm font-semibold">Periodos sin facturar</h2>
          <ul className="space-y-2">
            {data.skipped.map((p) => (
              <li key={p.start} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="min-w-0">
                  {periodoDe({ period_start: p.start, period_end: p.end })}{p.base_cents > 0 && ` · ${fmtMoney(p.base_cents, p.currency)}`} <span className="text-subtle">· {p.reason_text}</span>
                </span>
                <Button size="sm" variant="ghost" onClick={() => volverAFacturar.mutate(p.start)} loading={volverAFacturar.isPending && volverAFacturar.variables === p.start}>
                  Volver a facturar
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {isAdmin && <SubscriptionsSection workspaceId={ws.id} currency={ws.plan?.currency ?? 'EUR'} onChanged={invalidate} />}

      <WorkspaceAiSection workspaceId={ws.id} currency={ws.plan?.currency ?? 'EUR'} isAdmin={isAdmin} />

      {isAdmin && <AiKeysSection workspaceId={ws.id} currency={ws.plan?.currency ?? 'EUR'} />}

      {isAdmin && <AiPricingSection workspaceId={ws.id} currency={ws.plan?.currency ?? 'EUR'} />}

      {isAdmin && <BillingSettings detail={detail} onSaved={onSaved} />}

      <ConfirmModal
        open={!!confirming}
        onClose={() => setConfirming(null)}
        onConfirm={() => {
          if (!confirming) return;
          setStatus.mutate({ id: confirming.inv.id, status: confirming.status }, { onSettled: () => setConfirming(null) });
        }}
        title={confirming?.status === 'paid' ? 'Marcar como cobrada' : 'Emitir la factura'}
        message={
          confirming?.status === 'paid'
            ? `La factura ${confirming.inv.number ?? ''} por ${fmtMoney(cobrado, confirming.inv.currency)} pasará a cobrada. Es un estado definitivo que no se puede deshacer.`
            : confirming
              ? `Se emitirá esta factura por ${fmtMoney(confirming.inv.total_cents, confirming.inv.currency)}. Al emitirla recibe número de serie y queda bloqueada: ya no podrá editarse ni eliminarse, solo corregirse mediante una factura rectificativa.`
              : ''
        }
        confirmLabel={confirming?.status === 'paid' ? 'Marcar como cobrada' : 'Emitir'}
        confirmVariant="primary"
        loading={setStatus.isPending}
      >
        {confirming?.status === 'paid' && <ImporteCobrado inv={confirming.inv} value={cobrado} onChange={setCobrado} />}
      </ConfirmModal>

      <ConfirmModal
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (!deleting) return;
          if (periodo === 'no_facturar' && !motivo) return toast('Elige el motivo', 'err');
          remove.mutate(deleting.id);
        }}
        title="Eliminar borrador"
        message={
          deleting
            ? `Se eliminará el borrador por ${fmtMoney(deleting.total_cents, deleting.currency)} (${periodoDe(deleting)}). Los pagos únicos que incluía volverán a quedar pendientes.`
            : ''
        }
        loading={remove.isPending}
      >
        {deleting?.cycle_draft && (
          <div className="mt-3 space-y-3">
            <Segmented
              label="Periodo"
              full
              size="sm"
              value={periodo}
              onChange={setPeriodo}
              options={[
                { key: 'recalcular', label: 'Volver a calcular' },
                { key: 'no_facturar', label: 'No facturar este periodo' },
              ]}
            />
            {periodo === 'recalcular' ? (
              <p className="text-xs text-subtle">El borrador se generará de nuevo en la siguiente ejecución.</p>
            ) : (
              <>
                <Field label="Motivo">
                  <select className="input" value={motivo} onChange={(e) => setMotivo(e.target.value)}>
                    <option value="">Elegir</option>
                    <option value="mes_regalo">Mes de regalo</option>
                    <option value="no_prestado">Servicio no prestado o suspendido</option>
                    <option value="error">Error o duplicado</option>
                    <option value="personal">Cuenta personal, sin precio pactado</option>
                  </select>
                </Field>
                <p className="text-xs text-subtle">No elimina el IVA de un servicio prestado y ya exigible.</p>
              </>
            )}
          </div>
        )}
      </ConfirmModal>

      {viewing && data && <InvoiceView invoice={viewing} issuer={data.issuer} client={data.client} onClose={() => setViewing(null)} />}
      {editing && <InvoiceEditor invoice={editing} workspaceId={ws.id} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); invalidate(); }} />}
      {rectifying && <RectifyModal invoice={rectifying} onClose={() => setRectifying(null)} onSaved={() => { setRectifying(null); invalidate(); }} />}
    </div>
  );
}

/**
 * Emite una factura rectificativa sobre una factura ya emitida (inmutable). Por
 * defecto anula la original por completo; si se corrigen los importes, el sistema
 * factura la diferencia (revierte la original y aplica las líneas correctas).
 */
function RectifyModal({ invoice, onClose, onSaved }: { invoice: Invoice; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [cause, setCause] = useState<'R1' | 'R3' | 'R4'>('R1');
  const [correct, setCorrect] = useState(false);
  const [lines, setLines] = useState(invoice.lines.map((l) => ({ uid: lineUid(), label: l.label, qty: l.qty, unit: l.unitCents / 100, taxRate: l.taxRate ?? invoice.tax_rate, irpfRate: l.irpfRate ?? 0 })));

  const rectify = useMutation({
    mutationFn: () => {
      const payload: Record<string, unknown> = { reason: reason.trim(), cause };
      if (correct) {
        payload.lines = lines
          .filter((l) => l.label.trim())
          .map((l) => ({ label: l.label.trim(), kind: 'custom', qty: l.qty, unitCents: Math.round(l.unit * 100), taxRate: l.taxRate, irpfRate: l.irpfRate }));
      }
      return api.post(`/invoices/${invoice.id}/rectify`, payload);
    },
    onSuccess: () => { toast('Rectificativa creada en borrador', 'ok'); onSaved(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const setLine = (i: number, patch: Partial<{ label: string; qty: number; unit: number; taxRate: number; irpfRate: number }>) =>
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  return (
    <Modal open onClose={onClose} title={`Rectificar ${invoice.number ?? 'factura'}`} wide>
      <div className="flex flex-col gap-3">
        <p className="text-xs text-sub">
          La factura emitida es inmutable. Se creará una <strong>factura rectificativa</strong> (serie REC) enlazada a la original; se crea en borrador para que pueda revisarse antes de emitirla.
        </p>
        <Field label="Motivo de la rectificación" hint="Obligatorio; se muestra en la factura">
          <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Por ejemplo: error en el importe, descuento acordado, pedido cancelado" />
        </Field>
        {invoice.invoice_type !== 'simplificada' && (
          <Field label="Causa" hint="Se anota en el libro registro de facturas.">
            <select className="input sm:max-w-sm" value={cause} onChange={(e) => setCause(e.target.value as typeof cause)}>
              <option value="R1">Devolución, baja o descuento</option>
              <option value="R4">Error en los datos</option>
              <option value="R3">Factura impagada (art. 80.cuatro)</option>
            </select>
          </Field>
        )}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="h-4 w-4 shrink-0 accent-acc" checked={correct} onChange={(e) => setCorrect(e.target.checked)} />
          Corregir importes (en caso contrario, se anula la factura por completo)
        </label>
        {correct && (
          <div className="flex flex-col gap-2 rounded-lg border border-line p-3">
            <p className="text-xs text-subtle">Importes <strong>correctos</strong> (los que debería reflejar la factura). Se facturará la diferencia respecto a la original.</p>
            <div className="-mx-1 flex flex-col gap-2 overflow-x-auto px-1">
            <div className="grid min-w-[26.25rem] grid-cols-[1fr_4rem_5.25rem_4rem_2.25rem] items-center gap-2 px-1 text-xs font-medium text-subtle">
              <span>Concepto</span><span className="text-right">Cant.</span><span className="text-right">Precio</span><span className="text-right">IVA%</span><span />
            </div>
            {lines.map((l, i) => (
              <div key={l.uid} className="grid min-w-[26.25rem] grid-cols-[1fr_4rem_5.25rem_4rem_2.25rem] items-center gap-2">
                <input className="input" value={l.label} onChange={(e) => setLine(i, { label: e.target.value })} placeholder="Concepto" />
                <NumberInput className="input tnum text-right" inputMode="decimal" value={l.qty} min={0} onChange={(v) => setLine(i, { qty: v })} />
                <NumberInput className="input tnum text-right" inputMode="decimal" value={l.unit} step="0.01" onChange={(v) => setLine(i, { unit: v })} />
                <NumberInput className="input tnum text-right" inputMode="decimal" value={l.taxRate} min={0} max={100} onChange={(v) => setLine(i, { taxRate: v })} />
                <button onClick={() => setLines((ls) => ls.filter((_, idx) => idx !== i))} className="justify-self-center rounded-md p-1 text-subtle hover:text-err max-sm:p-2.5" title="Eliminar línea" aria-label="Eliminar línea">
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            </div>
            <button onClick={() => setLines((ls) => [...ls, { uid: lineUid(), label: '', qty: 1, unit: 0, taxRate: invoice.tax_rate, irpfRate: 0 }])} className="mt-1 self-start text-xs font-semibold text-acc-soft hover:underline">
              + Añadir línea
            </button>
          </div>
        )}
        <div className="mt-1 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button loading={rectify.isPending} disabled={reason.trim().length < 3} onClick={() => rectify.mutate()}>
            {correct ? 'Crear rectificativa' : 'Anular con rectificativa'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Vista de factura completa: emisor, cliente, líneas, impuestos y método de pago. */
function InvoiceView({ invoice, issuer, client, onClose }: { invoice: Invoice; issuer: BillingProfile; client: InvoicesResponse['client']; onClose: () => void }) {
  // Datos congelados al emitir (si existen); en borrador, los vivos del perfil/cliente.
  const em = invoice.issuer_snapshot ?? { tradeName: issuer.tradeName, companyName: issuer.companyName, taxId: issuer.taxId, address: issuer.address, email: issuer.email };
  // Con nombre comercial, la marca encabeza y debajo va el titular con su NIF y su dirección.
  const marca = em.tradeName?.trim() ?? '';
  const conMarca = marca !== '' && marca !== em.companyName.trim();
  const titular = [em.companyName.trim() && `Titular: ${em.companyName.trim()}`, em.taxId && `NIF ${em.taxId}`, em.address?.trim().replace(/\s*\n\s*/g, ', ')]
    .filter(Boolean)
    .join(' · ');
  const clientName = invoice.client_name ?? client.name;
  const clientTaxId = invoice.client_tax_id ?? client.billing_tax_id;
  const clientAddress = invoice.client_address ?? client.billing_address;
  const clientCountry = countryName(invoice.client_country ?? client.billing_country);
  const title = invoice.invoice_type === 'rectificativa' ? 'Factura rectificativa' : invoice.invoice_type === 'simplificada' ? 'Factura simplificada' : 'Factura';
  // Desglose de IVA; para facturas antiguas sin desglose, se sintetiza uno con el tipo único.
  const breakdown = invoice.tax_breakdown.length > 0
    ? invoice.tax_breakdown
    : invoice.tax_cents !== 0
      ? [{ rate: invoice.tax_rate, base_cents: invoice.subtotal_cents, quota_cents: invoice.tax_cents }]
      : [];
  return (
    <Modal open onClose={onClose} title={invoice.number ? `${title} ${invoice.number}` : `${title} (borrador)`} wide>
      <div className="flex flex-col gap-4 text-sm">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <p className="mb-1 eyebrow text-subtle">Emisor</p>
            {conMarca ? (
              <>
                <p className="font-semibold">{marca}</p>
                {titular && <p className="text-xs text-subtle">{titular}</p>}
              </>
            ) : (
              <>
                <p className="font-semibold">{em.companyName || 'Empresa emisora'}</p>
                {em.taxId && <p className="text-subtle">NIF {em.taxId}</p>}
                {em.address && <p className="whitespace-pre-line text-subtle">{em.address}</p>}
              </>
            )}
            {em.email && <p className="text-subtle">{em.email}</p>}
          </div>
          <div className="sm:text-right">
            <p className="mb-1 eyebrow text-subtle">Cliente</p>
            <p className="font-semibold">{clientName}</p>
            {clientTaxId && <p className="text-subtle">NIF {clientTaxId}</p>}
            {clientAddress && <p className="whitespace-pre-line text-subtle">{clientAddress}</p>}
            <p className="text-subtle">{clientCountry}</p>
            {!clientTaxId && <p className="text-xs text-warn">Falta el NIF del cliente para una factura completa.</p>}
            <p className="mt-2 text-subtle">
              {invoice.issued_at ? `Expedida ${fmtDate(invoice.issued_at)}` : 'Sin emitir'}
              {invoice.operation_date ? ` · operación ${fmtDate(invoice.operation_date)}` : ''}
            </p>
            <p className="text-xs text-subtle">{invoice.period_end > invoice.period_start ? `Periodo ${periodoDe(invoice)}` : `Factura puntual ${periodoDe(invoice)}`}</p>
            <StatusBadge {...estadoDeFactura(invoice, false)} className="mt-1" />
          </div>
        </div>

        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-[23.75rem] text-left text-xs">
            <thead className="bg-surface2 text-subtle">
              <tr>
                <th className="px-3 py-1.5 font-medium">Concepto</th>
                <th className="px-3 py-1.5 text-right font-medium">Cant.</th>
                <th className="px-3 py-1.5 text-right font-medium">Precio</th>
                <th className="px-3 py-1.5 text-right font-medium">IVA</th>
                <th className="px-3 py-1.5 text-right font-medium">Importe</th>
              </tr>
            </thead>
            <tbody className="tnum">
              {invoice.lines.map((l, i) => (
                <tr key={i} className="border-t border-line/60">
                  <td className="px-3 py-1.5">{l.label}</td>
                  <td className="px-3 py-1.5 text-right text-sub">{l.qty}</td>
                  <td className="px-3 py-1.5 text-right text-sub">{fmtMoney(l.unitCents, invoice.currency)}</td>
                  <td className="px-3 py-1.5 text-right text-sub">{l.taxRate ?? invoice.tax_rate}%</td>
                  <td className="px-3 py-1.5 text-right">{fmtMoney(l.amountCents, invoice.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {invoice.legal_mentions && (
          <p className="rounded-md border border-line bg-bg px-3 py-2 text-xs leading-snug text-sub">{invoice.legal_mentions}</p>
        )}

        <div className="ml-auto w-full max-w-[17.5rem] text-sm tnum">
          <div className="flex justify-between py-0.5 text-sub"><span>Base imponible</span><span>{fmtMoney(invoice.subtotal_cents, invoice.currency)}</span></div>
          {/* Desglose de IVA por tipo (obligatorio si concurren varios tipos). */}
          {breakdown.filter((b) => b.quota_cents !== 0 || b.rate > 0).map((b) => (
            <div key={b.rate} className="flex justify-between py-0.5 text-sub">
              <span>IVA {b.rate}% (s/ {fmtMoney(b.base_cents, invoice.currency)})</span>
              <span>{fmtMoney(b.quota_cents, invoice.currency)}</span>
            </div>
          ))}
          {invoice.irpf_cents !== 0 && (
            <div className="flex justify-between py-0.5 text-sub"><span>Retención IRPF ({invoice.irpf_rate}%)</span><span>{invoice.irpf_cents > 0 ? '−' : '+'}{fmtMoney(Math.abs(invoice.irpf_cents), invoice.currency)}</span></div>
          )}
          <div className="mt-1 flex justify-between border-t border-line pt-1.5 text-base font-semibold"><span>Total</span><span>{fmtMoney(invoice.total_cents, invoice.currency)}</span></div>
        </div>

        {invoice.status !== 'paid' && invoice.status !== 'void' && (issuer.iban || invoice.stripe_url) && (
          <div className="rounded-lg border border-line bg-bg p-3.5">
            <p className="mb-2 eyebrow text-subtle">Forma de pago</p>
            {issuer.iban && (
              <div className="flex items-center justify-between gap-2 text-xs">
                <div>
                  <p className="text-sub">Transferencia a {issuer.bankName || 'nuestra cuenta'}</p>
                  <p className="font-mono">{issuer.iban}{issuer.bic ? ` · ${issuer.bic}` : ''}</p>
                </div>
                <CopyButton value={issuer.iban} title="Copiar IBAN" />
              </div>
            )}
            {invoice.stripe_url && (
              <a href={invoice.stripe_url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex items-center gap-1.5 text-xs font-semibold text-acc-soft hover:underline">
                <CreditCard size={13} /> Pagar con tarjeta (Stripe)
              </a>
            )}
          </div>
        )}
        {issuer.footer && <p className="text-xs leading-snug text-subtle">{issuer.footer}</p>}
      </div>
    </Modal>
  );
}

function Stat({ label, value, unit }: { label: string; value: string; unit: string }) {
  return (
    <div className="rounded-lg border border-line bg-bg px-3 py-2.5">
      <p className="text-xs text-subtle">{label}</p>
      <p className="mt-0.5 tnum text-lg font-semibold leading-none">{value}</p>
      <p className="mt-1 text-micro text-subtle">{unit}</p>
    </div>
  );
}

function EMPTY_INVOICE(workspaceId: string, currency: string): Invoice {
  return {
    id: '', workspace_id: workspaceId, series_id: null, number: null, invoice_type: 'normal',
    rectifies_invoice_id: null, rectify_reason: null, rectify_cause: null, period_start: Date.now(), period_end: Date.now(),
    operation_date: null, status: 'draft', currency, subtotal_cents: 0, tax_cents: 0, tax_rate: 0,
    tax_breakdown: [], vat_regime: 'general', legal_mentions: null, irpf_rate: 0, irpf_cents: 0, total_cents: 0,
    lines: [{ label: '', kind: 'custom', qty: 1, unitCents: 0, amountCents: 0 }], plan_name: null,
    issuer_snapshot: null, client_name: null, client_tax_id: null, client_address: null,
    payment_method: null, stripe_url: null, issued_at: null, paid_at: null, locked: 0, notes: null, created_at: Date.now(),
  };
}

/** «del 1 dic al 1 ene» o, en una factura puntual (un trabajo, sin periodo), solo su fecha. */
function periodoDe(inv: { period_start: number; period_end: number }): string {
  return inv.period_end > inv.period_start ? `del ${fmtDate(inv.period_start)} al ${fmtDate(inv.period_end)}` : `del ${fmtDate(inv.period_start)}`;
}

function InvoiceEditor({ invoice, workspaceId, onClose, onSaved }: { invoice: Invoice; workspaceId: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  // Se conservan el TIPO de IVA y la NATURALEZA de cada línea: el servidor
  // recompone la factura con lo que llega, así que omitirlos aplicaba el tipo por
  // defecto a todo y una línea exenta pasaba a tributar al 21 %.
  const [lines, setLines] = useState(
    // El IRPF viaja por línea igual que el IVA: omitirlo hacía que el servidor
    // aplicara el tipo EFECTIVO de la cabecera a todas las líneas, retenciones
    // incluidas donde no las había.
    invoice.lines.map((l) => ({
      uid: lineUid(), label: l.label, kind: l.kind ?? 'custom', qty: l.qty, unit: l.unitCents / 100,
      taxRate: l.taxRate ?? invoice.tax_rate, irpfRate: l.irpfRate ?? 0, chargeId: l.chargeId, annualFee: l.annualFee, recomendacionId: l.recomendacionId,
    })),
  );
  const base = lines.reduce((s, l) => s + Math.round(l.qty * l.unit * 100), 0);
  const isNew = !invoice.id;

  const save = useMutation({
    mutationFn: () => {
      const payload = {
        lines: lines
          .filter((l) => l.label.trim())
          // `chargeId` viaja de vuelta: es lo que dice al servidor qué cargos
          // puntuales siguen en la factura y cuáles vuelven a estar pendientes.
          // `annualFee` y `recomendacionId`, igual: sin ellos la anualidad se
          // cobraría otra vez y el descuento volvería a estar pendiente.
          .map((l) => ({ label: l.label.trim(), kind: l.kind, qty: l.qty, unitCents: Math.round(l.unit * 100), taxRate: l.taxRate, irpfRate: l.irpfRate, chargeId: l.chargeId, annualFee: l.annualFee, recomendacionId: l.recomendacionId })),
      };
      return isNew ? api.post(`/workspaces/${workspaceId}/invoices`, payload) : api.patch(`/invoices/${invoice.id}`, payload);
    },
    onSuccess: () => { toast(isNew ? 'Factura creada' : 'Factura actualizada', 'ok'); onSaved(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const setLine = (i: number, patch: Partial<{ label: string; qty: number; unit: number; taxRate: number; irpfRate: number }>) =>
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  return (
    <Modal open onClose={onClose} title={isNew ? 'Nueva factura a medida' : 'Editar factura'} wide>
      <div className="flex flex-col gap-2">
        {/* Siete columnas fijas suman 438px y la hoja móvil da 350: la fila de
            una factura es tabular por naturaleza y no se apila bien, así que se
            le da su propio carril horizontal. Los totales y los botones se
            quedan fuera, que esos sí caben. */}
        <div className="-mx-1 flex flex-col gap-2 overflow-x-auto px-1">
        <div className="grid min-w-[32.5rem] grid-cols-[1fr_4rem_5.375rem_3.875rem_3.875rem_5.5rem_2.25rem] items-center gap-2 px-1 text-xs font-medium text-subtle">
          <span>Concepto</span><span className="text-right">Cant.</span><span className="text-right">Precio</span><span className="text-right">IVA %</span><span className="text-right">IRPF %</span><span className="text-right">Importe</span><span />
        </div>
        {lines.map((l, i) => (
          <div key={l.uid} className="grid min-w-[32.5rem] grid-cols-[1fr_4rem_5.375rem_3.875rem_3.875rem_5.5rem_2.25rem] items-center gap-2">
            <input className="input" value={l.label} onChange={(e) => setLine(i, { label: e.target.value })} placeholder="Por ejemplo: Plan Pro (mensual)" />
            <NumberInput className="input tnum text-right" inputMode="decimal" value={l.qty} min={0} onChange={(v) => setLine(i, { qty: v })} />
            <NumberInput className="input tnum text-right" inputMode="decimal" value={l.unit} step="0.01" onChange={(v) => setLine(i, { unit: v })} />
            <NumberInput className="input tnum text-right" inputMode="decimal" value={l.taxRate} min={0} max={100} onChange={(v) => setLine(i, { taxRate: v })} />
            <NumberInput className="input tnum text-right" inputMode="decimal" value={l.irpfRate} min={0} max={100} onChange={(v) => setLine(i, { irpfRate: v })} />
            <span className="tnum text-right text-sm">{fmtMoney(Math.round(l.qty * l.unit * 100), invoice.currency)}</span>
            <button onClick={() => setLines((ls) => ls.filter((_, idx) => idx !== i))} className="justify-self-center rounded-md p-1 text-subtle hover:text-err max-sm:p-2.5" title="Eliminar línea" aria-label="Eliminar línea">
              <Trash2 size={13} />
            </button>
          </div>
        ))}
        </div>
        <button onClick={() => setLines((ls) => [...ls, { uid: lineUid(), label: '', kind: 'custom', qty: 1, unit: 0, taxRate: invoice.tax_rate, irpfRate: 0, annualFee: undefined, chargeId: undefined, recomendacionId: undefined }])} className="mt-1 self-start text-xs font-semibold text-acc-soft hover:underline">
          + Añadir línea
        </button>
        {/* La suma de las líneas es la BASE IMPONIBLE, no el total: rotularla
            «Total» hacía creer que era el importe que se cobra. El total con IVA e
            IRPF lo calcula el servidor al guardar. */}
        <div className="mt-3 flex items-center justify-between border-t border-line pt-3">
          <span className="text-sm text-sub">Base imponible</span>
          <span className="tnum text-lg font-semibold">{fmtMoney(base, invoice.currency)}</span>
        </div>
        <p className="text-xs text-subtle">El IVA, la retención de IRPF y el total se recalculan en el servidor al guardar.</p>
        <div className="mt-2 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button loading={save.isPending} onClick={() => save.mutate()}>{isNew ? 'Crear factura' : 'Guardar'}</Button>
        </div>
      </div>
    </Modal>
  );
}

const SUB_STATUS: Record<Subscription['status'], { tone: 'ok' | 'warn' | 'neutral'; label: string }> = {
  active: { tone: 'ok', label: 'Activa' },
  paused: { tone: 'neutral', label: 'En pausa' },
  cancelled: { tone: 'neutral', label: 'Cancelada' },
};

/** Suscripciones y cargos puntuales que el cliente tiene contratados del catálogo. */
function SubscriptionsSection({ workspaceId, currency, onChanged }: { workspaceId: string; currency: string; onChanged: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const subsQ = useQuery({ queryKey: ['ws-subs', workspaceId], queryFn: () => api.get<SubscriptionsResponse>(`/workspaces/${workspaceId}/subscriptions`) });
  const productsQ = useQuery({ queryKey: ['products'], queryFn: () => api.get<{ products: Product[] }>('/products'), staleTime: 60_000 });
  const [adding, setAdding] = useState(false);
  const [charge, setCharge] = useState(false);
  // Suscripciones y cargos comparten la confirmación: en ambos casos se pierde
  // algo que no se recupera (el precio pactado, el cargo pendiente).
  const [toDelete, setToDelete] = useState<{ kind: 'sub' | 'charge'; id: string; name: string } | null>(null);

  const invalidate = () => { queryClient.invalidateQueries({ queryKey: ['ws-subs', workspaceId] }); onChanged(); };
  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) => api.patch(`/subscriptions/${id}`, { status }),
    onSuccess: () => { toast('Cuota actualizada', 'ok'); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const delSub = useMutation({
    mutationFn: (id: string) => api.del(`/subscriptions/${id}`),
    onSuccess: () => { toast('Cuota eliminada', 'ok'); setToDelete(null); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const delCharge = useMutation({
    mutationFn: (id: string) => api.del(`/charges/${id}`),
    onSuccess: () => { toast('Pago único eliminado', 'ok'); setToDelete(null); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const subs = subsQ.data?.subscriptions ?? [];
  const charges = subsQ.data?.charges ?? [];
  const activeProducts = (productsQ.data?.products ?? []).filter((p) => !p.archived && p.active);
  // Un producto de pago único se contrata como cargo puntual (una vez), no como
  // suscripción recurrente; el resto (recurrentes, por uso, por tramos) sí se suscribe.
  const subscribable = activeProducts.filter((p) => p.billing_model !== 'flat_one_off');
  const oneOffProducts = activeProducts.filter((p) => p.billing_model === 'flat_one_off');

  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3">
        <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold"><Boxes size={15} className="shrink-0 text-acc-soft" /> Servicios contratados</h2>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" onClick={() => setCharge(true)}><Plus size={13} /> Pago único</Button>
          <Button size="sm" onClick={() => setAdding(true)} disabled={subscribable.length === 0}><Plus size={13} /> Cuota</Button>
        </div>
      </div>

      {subsQ.isLoading ? (
        <Skeleton className="m-4 h-16" />
      ) : subsQ.isError ? (
        <ErrorState compact title="No se han podido cargar los servicios contratados" error={subsQ.error} onRetry={() => subsQ.refetch()} retrying={subsQ.isFetching} />
      ) : subs.length === 0 && charges.length === 0 ? (
        <p className="px-4 py-8 text-center text-xs text-subtle">
          No hay servicios contratados. {activeProducts.length === 0 ? 'Crea primero productos en el catálogo.' : 'Añade una cuota o un pago único del catálogo.'}
        </p>
      ) : (
        <>
          {subs.map((s, i) => (
            <div key={s.id} className={cx('flex flex-wrap items-center gap-3 px-4 py-3', i > 0 && 'border-t border-line')}>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium [overflow-wrap:anywhere]">{s.service_group || s.product_name}</span>
                  <StatusBadge tone={SUB_STATUS[s.status].tone} label={SUB_STATUS[s.status].label} />
                </div>
                <p className="mt-0.5 text-xs text-subtle tnum">
                  <EnLinea
                    datos={[
                      s.service_group && s.billing_model === 'subscription' && cobroDe(s),
                      ...(s.billing_model === 'metered' || s.billing_model === 'tiered'
                        ? [`${fmtMoney(s.unit_cents, s.currency)}/${s.unit || 'ud'}`, 'por uso']
                        : [`${fmtMoney(s.unit_cents, s.currency)} × ${s.qty}/${s.interval === 'yearly' ? 'año' : 'mes'}`]),
                      s.frozen ? 'precio fijo' : 'precio de catálogo',
                      // Cuota con la primera aplazada: hasta esa fecha el ciclo no la cobra.
                      s.status === 'active' && s.started_at > Date.now() && `primera cuota el ${fmtDate(s.started_at)}`,
                    ]}
                  />
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {s.status === 'active' ? (
                  <button onClick={() => setStatus.mutate({ id: s.id, status: 'paused' })} className="rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5" title="Pausar" aria-label="Pausar"><Pause size={14} /></button>
                ) : s.status === 'paused' ? (
                  <button onClick={() => setStatus.mutate({ id: s.id, status: 'active' })} className="rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5" title="Reanudar" aria-label="Reanudar"><Play size={14} /></button>
                ) : null}
                <button onClick={() => setToDelete({ kind: 'sub', id: s.id, name: s.product_name })} className="rounded-md p-1.5 text-subtle hover:bg-err/[.12] hover:text-err max-sm:p-2.5" title="Eliminar" aria-label="Eliminar"><Trash2 size={14} /></button>
              </div>
            </div>
          ))}
          {charges.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium [overflow-wrap:anywhere]">{c.label}</span>
                  <StatusBadge tone="info" label="Pago único pendiente" />
                </div>
                <p className="mt-0.5 text-xs text-subtle tnum">{fmtMoney(c.unit_cents, currency)} × {c.qty} · IVA {c.tax_rate}%</p>
              </div>
              <button onClick={() => setToDelete({ kind: 'charge', id: c.id, name: c.label })} className="rounded-md p-1.5 text-subtle hover:bg-err/[.12] hover:text-err max-sm:p-2.5" title="Eliminar pago único" aria-label="Eliminar pago único"><Trash2 size={14} /></button>
            </div>
          ))}
        </>
      )}
      <p className="border-t border-line px-4 py-2.5 text-xs text-subtle">La factura del ciclo incluye estas cuotas, su uso medido y los pagos únicos pendientes.</p>

      <ConfirmModal
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => {
          if (!toDelete) return;
          if (toDelete.kind === 'sub') delSub.mutate(toDelete.id);
          else delCharge.mutate(toDelete.id);
        }}
        title={toDelete?.kind === 'charge' ? 'Eliminar pago único' : 'Eliminar cuota'}
        message={
          toDelete?.kind === 'charge'
            ? `El pago único «${toDelete.name}» no se incluirá en la próxima factura.`
            : `«${toDelete?.name ?? ''}» dejará de facturarse a esta cuenta. Si tenía un precio pactado, se perderá.`
        }
        confirmLabel="Eliminar"
        loading={delSub.isPending || delCharge.isPending}
      />

      {adding && <AddSubscriptionModal workspaceId={workspaceId} products={subscribable} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); invalidate(); }} />}
      {charge && <AddChargeModal workspaceId={workspaceId} products={oneOffProducts} onClose={() => setCharge(false)} onSaved={() => { setCharge(false); invalidate(); }} />}
    </section>
  );
}

function AddSubscriptionModal({ workspaceId, products, onClose, onSaved }: { workspaceId: string; products: Product[]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [productId, setProductId] = useState(products[0]?.id ?? '');
  const [qty, setQty] = useState('1');
  const [customPrice, setCustomPrice] = useState('');
  const product = products.find((p) => p.id === productId);
  const metered = product && (product.billing_model === 'metered' || product.billing_model === 'tiered');

  const save = useMutation({
    mutationFn: () => api.post(`/workspaces/${workspaceId}/subscriptions`, {
      productId,
      qty: Number(qty) || 1,
      unitCents: customPrice.trim() ? Math.round(Number(customPrice) * 100) : undefined,
    }),
    onSuccess: () => { toast('Servicio contratado', 'ok'); onSaved(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <Modal open onClose={onClose} title="Añadir una cuota">
      <div className="flex flex-col gap-3.5">
        <Field label="Producto del catálogo">
          <select className="input" value={productId} onChange={(e) => setProductId(e.target.value)}>
            <OpcionesDeCatalogo productos={products} />
          </select>
        </Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Cantidad" hint={metered ? 'Multiplica el uso medido' : 'Número de unidades'}><input className="input tnum" type="number" inputMode="decimal" min={0} step="0.5" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
          <Field label="Precio a medida" hint="Si se deja vacío, se aplica el precio del catálogo"><input className="input tnum" type="number" inputMode="decimal" min={0} step="0.01" value={customPrice} onChange={(e) => setCustomPrice(e.target.value)} placeholder={product ? String(product.price_cents / 100) : ''} /></Field>
        </div>
        {product?.description && <p className="rounded-md border border-line bg-bg px-3 py-2 text-xs text-sub">{product.description}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!productId}>Contratar</Button>
        </div>
      </div>
    </Modal>
  );
}

function AddChargeModal({ workspaceId, products, onClose, onSaved }: { workspaceId: string; products: Product[]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [productId, setProductId] = useState(''); // '' = cargo libre a medida
  const [label, setLabel] = useState('');
  const [qty, setQty] = useState('1');
  const [price, setPrice] = useState('0');
  const [taxRate, setTaxRate] = useState('21');

  // Al elegir un producto de pago único del catálogo, autocompleta concepto,
  // precio e IVA (siguen siendo editables por si hay que ajustarlos).
  const pickProduct = (id: string) => {
    setProductId(id);
    const p = products.find((x) => x.id === id);
    if (p) {
      setLabel(p.name);
      setPrice(String(p.price_cents / 100));
      setTaxRate(String(p.tax_exempt ? 0 : p.tax_rate));
    }
  };

  const save = useMutation({
    mutationFn: () => api.post(`/workspaces/${workspaceId}/charges`, {
      productId: productId || undefined,
      label: label.trim(),
      qty: Number(qty) || 1,
      unitCents: Math.round(Number(price) * 100) || 0,
      taxRate: Number(taxRate) || 0,
    }),
    onSuccess: () => { toast('Pago único añadido', 'ok'); onSaved(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <Modal open onClose={onClose} title="Añadir pago único">
      <div className="flex flex-col gap-3.5">
        {products.length > 0 && (
          <Field label="Producto de pago único (catálogo)" hint="Completa automáticamente el concepto y el precio; también puede dejarse sin producto">
            <select className="input" value={productId} onChange={(e) => pickProduct(e.target.value)}>
              <option value="">Sin producto (concepto libre)</option>
              <OpcionesDeCatalogo productos={products} />
            </select>
          </Field>
        )}
        <Field label="Concepto"><input className="input" value={label} onChange={(e) => setLabel(e.target.value)} autoFocus placeholder="Ej.: Consultoría, migración, dominio" /></Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Cantidad"><input className="input tnum" type="number" inputMode="decimal" min={0} step="0.5" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
          <Field label="Precio unidad"><input className="input tnum" type="number" inputMode="decimal" step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} /></Field>
          <Field label="IVA (%)"><input className="input tnum" type="number" inputMode="decimal" min={0} max={100} value={taxRate} onChange={(e) => setTaxRate(e.target.value)} /></Field>
        </div>
        <p className="text-xs text-subtle">Se cobra una sola vez en la próxima factura del ciclo que se genere (no se repite).</p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!label.trim()}>Añadir</Button>
        </div>
      </div>
    </Modal>
  );
}

const KEY_STATUS: Record<WorkspaceApiKey['status'], { tone: 'ok' | 'err' | 'neutral'; label: string }> = {
  active: { tone: 'ok', label: 'Activa' },
  suspended: { tone: 'err', label: 'Suspendida' },
  revoked: { tone: 'neutral', label: 'Revocada' },
};

/** Claves de API de IA del cliente: acceso al gateway de los proveedores, con corte reversible. */
function AiKeysSection({ workspaceId, currency }: { workspaceId: string; currency: string }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['ws-keys', workspaceId], queryFn: () => api.get<WorkspaceKeysResponse>(`/workspaces/${workspaceId}/keys`) });
  const [creating, setCreating] = useState(false);
  // Revocar una clave es irreversible: como el resto de acciones destructivas
  // de la aplicación, pasa por una confirmación en vez de dispararse al primer clic.
  const [revoking, setRevoking] = useState<WorkspaceApiKey | null>(null);
  const [newName, setNewName] = useState('');
  const [budget, setBudget] = useState('');
  const [rpm, setRpm] = useState('');
  const [secret, setSecret] = useState<string | null>(null);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['ws-keys', workspaceId] });
  const create = useMutation({
    mutationFn: () => api.post<{ key: string }>(`/workspaces/${workspaceId}/keys`, {
      name: newName.trim(),
      budgetCentsMonth: budget.trim() ? Math.round(Number(budget) * 100) : null,
      rateLimitRpm: rpm.trim() ? Number(rpm) : null,
    }),
    onSuccess: (res) => { setSecret(res.key); setCreating(false); setNewName(''); setBudget(''); setRpm(''); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const block = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => api.post(`/workspaces/${workspaceId}/keys/${id}/${on ? 'block' : 'unblock'}`),
    onSuccess: () => { toast('Clave actualizada', 'ok'); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.del(`/workspaces/${workspaceId}/keys/${id}`),
    // El modal se cierra al terminar, no al pulsar: así se ve el estado de carga
    // y, si falla, la clave sigue a la vista y se puede reintentar.
    onSuccess: () => { toast('Clave revocada', 'ok'); setRevoking(null); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const keys = q.data?.keys ?? [];

  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3">
        <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold"><KeyRound size={15} className="shrink-0 text-acc-soft" /> Claves de IA</h2>
        <Button size="sm" onClick={() => setCreating(true)}><Plus size={13} /> Nueva clave</Button>
      </div>

      {q.data && !q.data.geminiConfigured && !q.data.anthropicConfigured && !q.data.openaiConfigured && (
        <p className="border-b border-line bg-warn/[.08] px-4 py-2 text-xs text-warn">
          Falta la clave de un proveedor de IA: las claves emitidas todavía no funcionan.{' '}
          <Link to="/accounting?tab=ia#gateway" className="font-semibold underline underline-offset-2">
            Añadir
          </Link>
        </p>
      )}

      {q.isLoading ? (
        <Skeleton className="m-4 h-14" />
      ) : q.isError ? (
        <ErrorState compact title="No se han podido cargar las claves" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : keys.length === 0 ? (
        <p className="px-4 py-8 text-center text-xs text-subtle">No hay claves. Emite una para que el cliente use los modelos de IA a través del gateway y se le facture el consumo.</p>
      ) : (
        keys.map((k, i) => (
          <div key={k.id} className={cx('flex flex-wrap items-center gap-3 px-4 py-3', i > 0 && 'border-t border-line')}>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{k.name}</span>
                <span className="font-mono text-xs text-subtle">{k.prefix}…</span>
                <StatusBadge tone={KEY_STATUS[k.status].tone} label={KEY_STATUS[k.status].label} size="sm" />
                {k.project_id && <Chip size="sm" title="Clave de la IA de un proyecto">Proyecto</Chip>}
              </div>
              <p className="mt-0.5 text-xs text-subtle">
                {k.allowed_models.length ? `${k.allowed_models.length} modelo(s) · ` : 'todos los modelos · '}
                {k.rate_limit_rpm ? `${k.rate_limit_rpm}/min · ` : ''}
                {k.last_used_at ? `último uso: ${timeAgo(k.last_used_at)}` : 'sin uso'}
              </p>
              {k.budget_cents_month != null && (
                <div className="mt-1.5 max-w-[13.75rem]">
                  <div className="flex items-center justify-between text-micro text-subtle tnum">
                    <span>{fmtMoney(k.spend_cents_cycle, currency)} / {fmtMoney(k.budget_cents_month, currency)}</span>
                    <span>{Math.min(100, Math.round((k.spend_cents_cycle / Math.max(1, k.budget_cents_month)) * 100))}%</span>
                  </div>
                  <div className="mt-0.5 h-1 overflow-hidden rounded-full bg-surface2">
                    <div className={cx('h-full rounded-full', k.spend_cents_cycle >= k.budget_cents_month ? 'bg-err' : 'bg-acc')} style={{ width: `${Math.min(100, (k.spend_cents_cycle / Math.max(1, k.budget_cents_month)) * 100)}%` }} />
                  </div>
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {k.status === 'active' ? (
                <button onClick={() => block.mutate({ id: k.id, on: true })} className="rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5" title="Suspender (corte manual)" aria-label="Suspender"><Ban size={14} /></button>
              ) : k.status === 'suspended' ? (
                <button onClick={() => block.mutate({ id: k.id, on: false })} className="rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5" title="Reactivar" aria-label="Reactivar"><Play size={14} /></button>
              ) : null}
              {/* Pasa por el ConfirmModal de abajo: antes revocaba al primer toque. */}
              {k.status !== 'revoked' && (
                <button onClick={() => setRevoking(k)} className="rounded-md p-1.5 text-subtle hover:bg-err/[.12] hover:text-err max-sm:p-2.5" title="Revocar (irreversible)" aria-label="Revocar"><Trash2 size={14} /></button>
              )}
            </div>
          </div>
        ))
      )}
      <p className="border-t border-line px-4 py-2.5 text-xs text-subtle">
        Gemini en <span className="font-mono">/gw/v1beta/models/&lt;modelo&gt;:generateContent</span>, Anthropic en <span className="font-mono">/gw/anthropic/v1/messages</span> y OpenAI en <span className="font-mono">/gw/openai/v1/responses</span> (o <span className="font-mono">/chat/completions</span>), con la misma clave. El consumo se factura según el modo de cobro de la cuenta.
      </p>

      <ConfirmModal
        open={!!revoking}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        title="Revocar la clave"
        message={`«${revoking?.name ?? ''}» dejará de funcionar de inmediato y no se podrá recuperar. Las integraciones que la utilicen empezarán a recibir errores.`}
        confirmLabel="Revocar"
        loading={revoke.isPending}
      />

      {/* Modal: crear clave */}
      <Modal open={creating} onClose={() => setCreating(false)} title="Nueva clave de IA">
        <div className="flex flex-col gap-3.5">
          <Field label="Nombre" hint="Nombre identificativo (por ejemplo, «Producción»)"><input className="input" value={newName} onChange={(e) => setNewName(e.target.value)} autoFocus placeholder="Producción" /></Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={`Presupuesto/mes (${currency})`} hint="Si se deja vacío, no hay límite"><input className="input tnum" type="number" inputMode="decimal" min={0} step="0.01" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="50" /></Field>
            <Field label="Límite (pet./min)" hint="Si se deja vacío, no hay límite"><input className="input tnum" type="number" inputMode="numeric" min={1} value={rpm} onChange={(e) => setRpm(e.target.value)} placeholder="60" /></Field>
          </div>
          <p className="text-xs text-subtle">Al superar el presupuesto del ciclo, el proxy rechaza las peticiones (402) hasta el siguiente periodo; el límite por minuto protege frente a picos.</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setCreating(false)}>Cancelar</Button>
            <Button onClick={() => create.mutate()} loading={create.isPending} disabled={!newName.trim()}>Crear clave</Button>
          </div>
        </div>
      </Modal>

      {/* Modal: mostrar el secreto una sola vez */}
      <Modal open={!!secret} onClose={() => setSecret(null)} title="Copia la clave ahora">
        <div className="flex flex-col gap-3">
          <p className="text-sm text-sub">La clave se muestra una sola vez. Guárdala en un lugar seguro; no será posible volver a consultarla.</p>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-2.5">
            <code className="min-w-0 flex-1 truncate font-mono text-xs">{secret}</code>
            {secret && <CopyButton value={secret} title="Copiar clave" />}
          </div>
          <div className="flex justify-end"><Button onClick={() => setSecret(null)}>Aceptar</Button></div>
        </div>
      </Modal>
    </section>
  );
}

/**
 * Precios de IA de este cliente: activa (a un clic) la facturación de IA dándolo de
 * alta a los productos de IA del catálogo al precio global, y permite fijarle un
 * precio propio por medidor. Vacío = precio global del catálogo. Se apoya en el
 * override `unit_cents` de la suscripción; no cambia la lógica de facturación.
 */
function AiPricingSection({ workspaceId, currency }: { workspaceId: string; currency: string }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const productsQ = useQuery({ queryKey: ['products'], queryFn: () => api.get<{ products: Product[] }>('/products'), staleTime: 60_000 });
  const subsQ = useQuery({ queryKey: ['ws-subs', workspaceId], queryFn: () => api.get<SubscriptionsResponse>(`/workspaces/${workspaceId}/subscriptions`) });
  const [drafts, setDrafts] = useState<Record<string, string>>({}); // subId → € por unidad de precio
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['ws-subs', workspaceId] });

  const iaProducts = (productsQ.data?.products ?? []).filter((p) => p.meter?.startsWith('ai_') && p.active && !p.archived && (p.billing_model === 'metered' || p.billing_model === 'tiered'));
  const iaSubs = (subsQ.data?.subscriptions ?? []).filter((s) => s.meter?.startsWith('ai_'));
  const productById = new Map(iaProducts.map((p) => [p.id, p]));
  const assigned = new Set(iaSubs.map((s) => s.product_id));
  const unassigned = iaProducts.filter((p) => !assigned.has(p.id));

  const assign = useMutation({
    // allSettled: un producto que falle no debe esconder los que sí se han
    // activado; antes un 4xx tiraba todo y la lista no se refrescaba.
    mutationFn: async () => {
      const results = await Promise.allSettled(unassigned.map((p) => api.post(`/workspaces/${workspaceId}/subscriptions`, { productId: p.id })));
      const failed = results.filter((r) => r.status === 'rejected');
      if (failed.length) {
        const first = failed[0] as PromiseRejectedResult;
        throw new Error(`${failed.length} de ${results.length} productos no se han podido activar: ${(first.reason as Error)?.message ?? ''}`);
      }
    },
    onSuccess: () => toast('IA activada para este cliente', 'ok'),
    onError: (err: Error) => toast(err.message, 'err'),
    onSettled: () => invalidate(),
  });
  const setPrice = useMutation({
    mutationFn: ({ subId, unitCents }: { subId: string; unitCents: number | null }) => api.patch(`/subscriptions/${subId}`, { unitCents }),
    onSuccess: () => { toast('Precio del cliente guardado', 'ok'); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const clearDraft = (subId: string) => setDrafts((prev) => { const n = { ...prev }; delete n[subId]; return n; });

  if (iaProducts.length === 0 && iaSubs.length === 0) {
    return (
      <section className="card p-5">
        <h2 className="text-base font-semibold">Precios de IA de este cliente</h2>
        <p className="mt-2 text-xs text-subtle">Crea primero productos de IA en el <Link to="/catalog" className="tap text-acc-soft hover:underline">catálogo</Link>; después podrás activarlos aquí con un precio propio.</p>
      </section>
    );
  }

  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3">
        <h2 className="min-w-0 text-base font-semibold">Precios de IA de este cliente</h2>
        {unassigned.length > 0 && (
          <Button size="sm" onClick={() => assign.mutate()} loading={assign.isPending}>
            <Plus size={13} /> {iaSubs.length === 0 ? 'Facturar IA a este cliente' : 'Añadir productos nuevos'}
          </Button>
        )}
      </div>

      {iaSubs.length === 0 ? (
        <p className="px-4 py-8 text-center text-xs text-subtle">Todavía no se factura IA a este cliente. Actívala para cobrar el consumo a precio de catálogo o con un precio propio por medidor.</p>
      ) : (
        iaSubs.map((s, i) => {
          const prod = productById.get(s.product_id);
          const globalCents = prod?.price_cents ?? s.unit_cents; // PVP global de referencia
          const val = drafts[s.id] !== undefined ? drafts[s.id] : s.frozen ? String(s.unit_cents / 100) : '';
          const savePrice = () => {
            // Se guarda lo que MUESTRA el campo (`val`), no solo el borrador: si el
            // operador pulsaba Guardar sin tocar nada, `drafts[s.id]` estaba vacío y
            // el precio pactado se borraba volviendo al del catálogo.
            const raw = val.trim();
            const unitCents = raw === '' ? null : Math.max(0, Math.round((parseFloat(raw.replace(',', '.')) || 0) * 100));
            setPrice.mutate({ subId: s.id, unitCents });
            clearDraft(s.id);
          };
          return (
            <div key={s.id} className={cx('flex flex-wrap items-center gap-3 px-4 py-3', i > 0 && 'border-t border-line')}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{s.product_name}</span>
                  <StatusBadge tone={s.frozen ? 'info' : 'neutral'} label={s.frozen ? 'Precio propio' : 'Precio global'} />
                </div>
                <p className="mt-0.5 text-xs text-subtle tnum">Global {fmtMoney(globalCents, currency)} · por {prod?.unit || 'ud'}</p>
              </div>
              {/* Un producto por TRAMOS se tarifa siempre con su tabla de tramos:
                  el precio por cuenta no lo aplica el motor de facturación, así que
                  no se ofrece aquí (prometía un descuento que no se cobraría). */}
              {prod?.billing_model === 'tiered' ? (
                <p className="shrink-0 text-xs text-subtle">
                  Precio por tramos: se edita en el <Link to="/catalog" className="tap text-acc-soft hover:underline">catálogo</Link>.
                </p>
              ) : (
                <div className="flex shrink-0 items-center gap-1.5">
                  <div className="relative">
                    <input className="input h-mini w-28 tnum pr-7" inputMode="decimal" value={val} placeholder={String(globalCents / 100)}
                      onChange={(e) => setDrafts((prev) => ({ ...prev, [s.id]: e.target.value }))} />
                    <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-xs text-subtle">{currency === 'EUR' ? '€' : currency}</span>
                  </div>
                  <Button size="sm" variant="ghost" loading={setPrice.isPending && setPrice.variables?.subId === s.id} onClick={savePrice}>Guardar</Button>
                  {s.frozen && (
                    <button className="rounded p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5" title="Volver al precio global" aria-label="Volver al precio global" onClick={() => { setPrice.mutate({ subId: s.id, unitCents: null }); clearDraft(s.id); }}><Undo2 size={14} /></button>
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
      <p className="border-t border-line px-4 py-2.5 text-xs text-subtle">
        Si se deja vacío, se aplica el <Link to="/catalog" className="tap text-acc-soft hover:underline">precio del catálogo</Link>; un precio propio es pactado y no recibe el descuento de la cuenta.
      </p>
    </section>
  );
}

function BillingSettings({ detail, onSaved }: { detail: Detail; onSaved: () => void }) {
  const toast = useToast();
  const ws = detail.workspace;
  const [email, setEmail] = useState(ws.billing_email ?? '');
  const [taxId, setTaxId] = useState(ws.billing_tax_id ?? '');
  const [address, setAddress] = useState(ws.billing_address ?? '');
  const [country, setCountry] = useState(ws.billing_country ?? DEFAULT_COUNTRY);
  const [day, setDay] = useState(String(ws.billing_day));
  const initDisc = ws.discount_pct == null ? '' : String(ws.discount_pct);
  const [disc, setDisc] = useState(initDisc);
  const [notes, setNotes] = useState(ws.notes ?? '');
  const [contactName, setContactName] = useState(ws.contact_name ?? '');
  const [contactPhone, setContactPhone] = useState(ws.contact_phone ?? '');
  const [exempt, setExempt] = useState(!!ws.billing_exempt);
  const dirty =
    exempt !== !!ws.billing_exempt ||
    contactName !== (ws.contact_name ?? '') ||
    contactPhone !== (ws.contact_phone ?? '') ||
    email !== (ws.billing_email ?? '') ||
    taxId !== (ws.billing_tax_id ?? '') ||
    address !== (ws.billing_address ?? '') ||
    country !== (ws.billing_country ?? DEFAULT_COUNTRY) ||
    day !== String(ws.billing_day) ||
    disc !== initDisc ||
    notes !== (ws.notes ?? '');
  const save = useMutation({
    mutationFn: () =>
      api.patch(`/workspaces/${ws.id}`, {
        billingEmail: email.trim() || null,
        billingTaxId: taxId.trim() || null,
        billingAddress: address.trim() || null,
        billingCountry: country,
        billingDay: Number(day) || 1,
        // Vacío = hereda el descuento del plan (null); un número lo sobreescribe.
        discountPct: disc.trim() === '' ? null : Math.max(0, Math.min(100, Number(disc) || 0)),
        notes: notes.trim() || null,
        contactName: contactName.trim() || null,
        contactPhone: contactPhone.trim() || null,
        ...(exempt !== !!ws.billing_exempt && { billingExempt: exempt }),
      }),
    onSuccess: () => { toast('Datos de facturación guardados', 'ok'); onSaved(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  return (
    <section className="card p-5">
      <h2 className="mb-3 text-base font-semibold">Datos de facturación del cliente</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Persona de contacto"><input className="input" value={contactName} onChange={(e) => setContactName(e.target.value)} /></Field>
        <Field label="Teléfono"><input className="input" type="tel" value={contactPhone} onChange={(e) => setContactPhone(e.target.value)} /></Field>
        <Field label="NIF / CIF" hint="Obligatorio en factura completa"><input className="input" value={taxId} onChange={(e) => setTaxId(e.target.value)} placeholder="Ej.: B12345678" /></Field>
        <Field label="Correo electrónico de facturación"><input className="input" type="email" autoComplete="email" autoCapitalize="none" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Ej.: pagos@cliente.com" /></Field>
      </div>
      <Field label="Domicilio fiscal"><textarea className="input min-h-14" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Ej.: Calle, nº · CP Población · Provincia" /></Field>
      <Field label="País" hint="Determina el régimen de IVA aplicable">
        <select className="input" value={country} onChange={(e) => setCountry(e.target.value)}>
          {COUNTRY_OPTIONS.map((c) => (
            <option key={c.code} value={c.code}>{c.name}</option>
          ))}
        </select>
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Día de cobro" hint="1–28"><input className="input tnum" type="number" inputMode="numeric" min={1} max={28} value={day} onChange={(e) => setDay(e.target.value)} /></Field>
        <Field label="Descuento (%)" hint="Si se deja vacío, se hereda el del plan"><input className="input tnum" type="number" inputMode="decimal" min={0} max={100} step="0.5" value={disc} onChange={(e) => setDisc(e.target.value)} placeholder="Del plan" /></Field>
      </div>
      <Field label="Notas internas"><textarea className="input min-h-16" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Condiciones, contacto, referencia" /></Field>
      <label className="mt-3 flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-acc" checked={exempt} onChange={(e) => setExempt(e.target.checked)} />
        <span>
          Sin facturación
          <span className="block text-xs text-subtle">
            Para cuentas propias o personales: sin facturas automáticas ni avisos de renovación, tampoco de periodos pasados. Los límites y servicios no cambian.
            Al desmarcar, se factura desde ese día.
          </span>
        </span>
      </label>
      <div className="mt-3 flex justify-end">
        <Button size="sm" onClick={() => save.mutate()} loading={save.isPending} disabled={!dirty}>Guardar</Button>
      </div>
    </section>
  );
}

// ---------------- Página ----------------

/** El móvil que recibe los códigos de seguridad. Se quita cuando el cliente lo ha perdido; sin móvil verificado no hay nada que enseñar. */
function MovilVerificadoCuenta({ workspaceId }: { workspaceId: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [quitar, setQuitar] = useState(false);
  const clave = ['workspace-movil', workspaceId];
  const ruta = `/workspaces/${encodeURIComponent(workspaceId)}/movil-verificado`;
  const { data } = useQuery({ queryKey: clave, queryFn: () => api.get<{ movil: { numero: string; verificado: number } | null }>(ruta) });
  const borrar = useMutation({
    mutationFn: () => api.del(ruta),
    onSuccess: () => {
      setQuitar(false);
      toast('Móvil quitado. Se ha avisado al cliente.', 'ok');
      void qc.invalidateQueries({ queryKey: clave });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  if (!data?.movil) return null;
  return (
    <section className="card p-5">
      <h2 className="mb-1 text-base font-semibold">Móvil verificado</h2>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <span className="min-w-0 text-sm">
          <span className="tnum">{data.movil.numero}</span>
          <span className="text-sub"> · verificado el {new Date(data.movil.verificado).toLocaleDateString('es-ES')}</span>
        </span>
        <Button size="sm" variant="secondary" onClick={() => setQuitar(true)}>
          Quitar
        </Button>
      </div>
      <ConfirmModal
        open={quitar}
        title="Quitar el móvil verificado"
        message="Hazlo solo si el cliente ha perdido el móvil y has comprobado que es él. Sus códigos llegarán al correo hasta que verifique otro."
        confirmLabel="Quitar"
        onConfirm={() => borrar.mutate()}
        onClose={() => setQuitar(false)}
        loading={borrar.isPending}
      />
    </section>
  );
}

/** Código de cliente y números de WhatsApp vinculados a la cuenta. */
function WhatsappCuenta({ workspaceId }: { workspaceId: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [quitar, setQuitar] = useState<{ id: string; numero: string } | null>(null);
  const datos = useQuery({
    queryKey: ['workspace-whatsapp', workspaceId],
    queryFn: () =>
      api.get<{ codigo: string; numeros: { id: string; numero: string; metodo: 'telefono' | 'correo'; verificadoEl: number }[] }>(
        `/workspaces/${encodeURIComponent(workspaceId)}/whatsapp`,
      ),
  });
  const quitarNumero = useMutation({
    mutationFn: (numeroId: string) => api.del(`/workspaces/${encodeURIComponent(workspaceId)}/whatsapp/numeros/${encodeURIComponent(numeroId)}`),
    onSuccess: () => {
      setQuitar(null);
      toast('Número desvinculado', 'ok');
      void qc.invalidateQueries({ queryKey: ['workspace-whatsapp', workspaceId] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <section className="card p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">WhatsApp</h2>
        {datos.data?.codigo && (
          <span className="inline-flex items-center gap-1.5 text-sm">
            <span className="text-sub">Código de cliente</span>
            <span className="font-mono font-medium">{datos.data.codigo}</span>
            <CopyButton value={datos.data.codigo} />
          </span>
        )}
      </div>
      {datos.isLoading ? (
        <Skeleton className="h-10" />
      ) : datos.isError ? (
        <ErrorState compact error={datos.error} onRetry={() => datos.refetch()} retrying={datos.isFetching} />
      ) : !datos.data || datos.data.numeros.length === 0 ? (
        <p className="text-sm text-sub">Ningún número vinculado. El cliente lo vincula escribiendo su código de cliente por WhatsApp.</p>
      ) : (
        <ul className="divide-y divide-line">
          {datos.data.numeros.map((n) => (
            <li key={n.id} className="flex min-w-0 items-center justify-between gap-3 py-2">
              <span className="min-w-0 text-sm">
                <span className="tnum">{n.numero}</span>
                <span className="text-sub">
                  {' · '}
                  {n.metodo === 'telefono' ? 'verificado por el teléfono de la ficha' : 'verificado por correo'} · {new Date(n.verificadoEl).toLocaleDateString('es-ES')}
                </span>
              </span>
              <Button size="sm" variant="secondary" onClick={() => setQuitar({ id: n.id, numero: n.numero })}>
                Desvincular
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmModal
        open={!!quitar}
        title="Desvincular el número"
        message={`${quitar?.numero ?? ''} dejará de poder consultar esta cuenta por WhatsApp hasta que se vuelva a verificar.`}
        confirmLabel="Desvincular"
        onConfirm={() => quitar && quitarNumero.mutate(quitar.id)}
        onClose={() => setQuitar(null)}
        loading={quitarNumero.isPending}
      />
    </section>
  );
}

export default function WorkspacePage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  // `?tab=` permite enlazar a una pestaña (p. ej. las facturas desde un presupuesto).
  const [pedida, setPedida] = useState(() => new URLSearchParams(window.location.search).get('tab') ?? 'resumen');
  const [toDelete, setToDelete] = useState(false);

  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const isAdmin = me.data?.user?.role === 'admin';

  const detail = useQuery({ queryKey: ['workspace', id], queryFn: () => api.get<Detail>(`/workspaces/${id}`), enabled: !!id });
  const modules = useQuery({ queryKey: ['modules'], queryFn: () => api.get<{ modules: ModuleDef[] }>('/modules'), staleTime: 300_000 });
  // `!!`: con `me` aún sin resolver `isAdmin` es undefined, y para react-query
  // «undefined» es «activada»: un propietario pedía /plans y recibía un 403.
  // Casi estáticos (los edita Planes, que invalida la clave): no hay que volver a pedirlos en cada visita.
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api.get<{ plans: Plan[] }>('/plans'), enabled: !!isAdmin, staleTime: 60_000 });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['workspace', id] });
    queryClient.invalidateQueries({ queryKey: ['workspaces'] });
  };

  const setStatus = useMutation({
    mutationFn: (status: 'active' | 'suspended') => api.patch(`/workspaces/${id}`, { status }),
    onSuccess: (_r, status) => { toast(status === 'suspended' ? 'Cuenta suspendida' : 'Cuenta reactivada', 'ok'); refresh(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/workspaces/${id}`),
    onSuccess: () => { toast('Cuenta eliminada', 'ok'); queryClient.invalidateQueries({ queryKey: ['workspaces'] }); navigate('/workspaces'); },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (detail.isLoading) {
    return (
      <div className="mx-auto max-w-[56.25rem] px-4 py-8 sm:px-6">
        <Skeleton className="h-8 w-56" />
        <Skeleton className="mt-6 h-64 w-full" />
      </div>
    );
  }
  if (detail.isError || !detail.data) {
    return (
      <div className="mx-auto max-w-[56.25rem] px-4 py-8 sm:px-6">
        {isAdmin && (
          <Link to="/workspaces" className="mb-4 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-txt max-sm:-mt-2 max-sm:mb-2 max-sm:py-2">
            <ArrowLeft size={13} /> Cuentas y clientes
          </Link>
        )}
        <div className="card">
          <ErrorState
            title="No se ha podido cargar la cuenta"
            error={detail.error}
            onRetry={() => detail.refetch()}
            retrying={detail.isFetching}
          />
        </div>
      </div>
    );
  }

  const d = detail.data;
  const ws = d.workspace;
  const suspended = ws.status === 'suspended';

  const tabs = [
    { key: 'resumen', label: 'Resumen y cuota' },
    { key: 'correo', label: 'Correo' },
    { key: 'facturacion', label: 'Facturación' },
    ...(isAdmin ? [{ key: 'presupuestos', label: 'Presupuestos' }] : []),
    { key: 'uso', label: 'Uso' },
    { key: 'usuarios', label: 'Usuarios' },
    { key: 'actividad', label: 'Actividad' },
    { key: 'modulos', label: 'Módulos' },
    ...(isAdmin ? [{ key: 'datos', label: 'Datos' }] : []),
  ];
  // Un enlace antiguo a una pestaña que ya no está abre la primera, no una página vacía.
  const tab = tabs.some((t) => t.key === pedida) ? pedida : 'resumen';

  return (
    <div className="mx-auto max-w-[56.25rem] px-4 py-7 sm:px-6 sm:py-9">
      {isAdmin && (
        <Link to="/workspaces" className="mb-4 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-txt max-sm:-mt-2 max-sm:mb-2 max-sm:py-2">
          <ArrowLeft size={13} /> Cuentas y clientes
        </Link>
      )}
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="min-w-0 text-2xl font-semibold">{ws.name}</h1>
            <StatusBadge tone={estadoDeCuenta(ws).tone} label={estadoDeCuenta(ws).label} />
          </div>
          <p className="mt-1 text-sm text-sub">
            {ws.plan && ws.plan_id ? `Plan ${ws.plan.name}` : 'Sin plan'} · {ws.allocation.projects} {ws.allocation.projects === 1 ? 'proyecto' : 'proyectos'} ·{' '}
            {ws.allocation.members} {ws.allocation.members === 1 ? 'usuario' : 'usuarios'}
          </p>
        </div>
        {isAdmin && (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => navigate(`/launch?workspace=${encodeURIComponent(ws.id)}`)}>
              <Rocket size={13} /> Ampliar servicios
            </Button>
            {suspended && (
              <Button size="sm" variant="secondary" onClick={() => setStatus.mutate('active')} loading={setStatus.isPending}>
                <Play size={13} /> Reactivar
              </Button>
            )}
            <MenuFila
              de={ws.name}
              acciones={[
                ...(suspended ? [] : [{ texto: 'Suspender la cuenta', icono: <Pause size={14} />, onClick: () => setStatus.mutate('suspended'), disabled: setStatus.isPending }]),
                { texto: 'Eliminar la cuenta', icono: <Trash2 size={14} />, onClick: () => setToDelete(true), peligro: true },
              ]}
            />
          </div>
        )}
      </div>

      {suspended && (
        <div className="mb-5 flex items-center gap-2 rounded-xl border border-warn/30 bg-warn/[.09] px-4 py-2.5 text-xs text-warn">
          <Pause size={14} /> Cuenta suspendida: no admite despliegues ni operaciones nuevas; los servicios en ejecución se mantienen activos.
        </div>
      )}

      <Tabs enPagina tabs={tabs} active={tab} onChange={setPedida} className="mb-5" />
      {/* La clave incluye el id: al cambiar de cuenta se remonta el contenido y
          se reinicia el estado derivado (cuota editable, módulos, borradores). */}
      <div key={`${ws.id}:${tab}`} className="tab-in">
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          {tab === 'resumen' && (
            <div className="flex flex-col gap-5">
              <ServiciosCuenta workspaceId={ws.id} isAdmin={!!isAdmin} sinRecursos onOpenTab={setPedida} />
              <ResumenTab detail={d} isAdmin={!!isAdmin} plans={plans.data?.plans ?? []} onSaved={refresh} />
              {isAdmin && <MinutosCuenta workspaceId={ws.id} />}
              {isAdmin && <WhatsappCuenta workspaceId={ws.id} />}
              {isAdmin && <RecuperacionAcceso workspaceId={ws.id} />}
              {isAdmin && <MovilVerificadoCuenta workspaceId={ws.id} />}
              {isAdmin && <ServidorCuenta workspaceId={ws.id} serverId={ws.server_id} />}
            </div>
          )}
          {tab === 'correo' && <CorreoTab workspaceId={ws.id} isAdmin={!!isAdmin} />}
          {tab === 'actividad' && <ActividadTab workspaceId={ws.id} isAdmin={!!isAdmin} onOpenTab={setPedida} />}
          {tab === 'uso' && <UsoTab detail={d} />}
          {tab === 'modulos' && <ModulosTab detail={d} isAdmin={!!isAdmin} modules={modules.data?.modules ?? []} onSaved={refresh} />}
          {tab === 'usuarios' && <UsuariosTab detail={d} isAdmin={!!isAdmin} onSaved={refresh} />}
          {tab === 'facturacion' && <FacturacionTab detail={d} isAdmin={!!isAdmin} onSaved={refresh} />}
          {tab === 'presupuestos' && isAdmin && <PresupuestosCuenta workspaceId={ws.id} />}
          {tab === 'datos' && isAdmin && <DatosTab workspaceId={ws.id} nombre={ws.name} ofertas={ws.offers ?? SIN_INFORMAR} onChanged={refresh} />}
        </Suspense>
      </div>

      <ConfirmModal
        open={toDelete}
        onClose={() => setToDelete(false)}
        onConfirm={() => remove.mutate()}
        title="Eliminar cuenta"
        message={`Se eliminarán «${ws.name}» y sus ${d.members.length} usuario(s). Sus ${d.projects.length} proyecto(s) quedarán sin asignar (no se eliminan).`}
        loading={remove.isPending}
      />
    </div>
  );
}
