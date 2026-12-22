import { memo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Archive, Bell, CheckCircle2, Cpu, FileText, Inbox, Lightbulb, ListChecks, MemoryStick, Power, Receipt, RefreshCw, Rocket, RotateCcw } from 'lucide-react';
import { api } from '../api';
import { ResumenDiarioAjuste } from '../components/pendientes/ResumenDiarioAjuste';
import { Button, Chip, ErrorState, Segmented, Skeleton, useToast } from '../components/ui';
import { Alert, Me } from '../types';
import { ALERT_TYPE_LABEL, cx, fmtDateTime, SEVERITY_LABEL } from '../utils';

/** Lo justo de `/settings` para saber si alguna alerta sale del panel. */
interface AlertChannels {
  hasTelegramToken: boolean;
  alertWebhookUrl: string | null;
  alertDiscordUrl: string | null;
  alertTelegramChat: string | null;
  alertGithubRepo: string | null;
  hasGithubIssuesToken: boolean;
}

/** Color del nivel en la línea de contexto (el riel y el icono ya lo llevan). */
const SEVERITY_TEXT: Record<string, string> = {
  critical: 'text-err',
  warning: 'text-warn',
  info: 'text-info',
};

const TYPE_ICON: Record<string, typeof Rocket> = {
  deploy_failed: Rocket,
  deploy_interrupted: Rocket,
  autodeploy_failing: Rocket,
  cpu_high: Cpu,
  mem_high: MemoryStick,
  service_down: Power,
  crash_loop: RefreshCw,
  backup_failed: Archive,
  copias_externas_atrasadas: Archive,
  copias_externas_fallidas: Archive,
};

/**
 * Las alertas de negocio (presupuestos, solicitudes, facturas, cuentas) y las
 * que abre «Pendiente» salían con el tipo en crudo (`quote_accepted`) y con el
 * cohete de los despliegues. Solo las ve la administración.
 */
const ETIQUETA_NEGOCIO: Record<string, string> = {
  negocio: 'Aviso de negocio',
  quote_accepted: 'Presupuesto aceptado',
  quote_rejected: 'Presupuesto rechazado',
  quote_changes_requested: 'Cambios solicitados en un presupuesto',
  quote_transfer_notified: 'Transferencia avisada',
  quote_provision_failed: 'Activación fallida',
  request_new: 'Solicitud nueva',
  portal_invoice_transfer_notified: 'Transferencia avisada',
  invoice_auto_issued: 'Factura emitida',
  invoice_email_failed: 'Factura sin enviar',
  ws_invoice_overdue: 'Factura vencida',
  ws_ai_suspended: 'Servicio suspendido por impago',
  ws_cancelled: 'Cuenta cancelada por impago',
  ws_cancelled_paid: 'Cuenta cancelada y pagada',
  ws_reactivated: 'Cuenta reactivada',
  server_down: 'Servidor sin respuesta',
  pendiente_disco: 'Disco del servidor',
  pendiente_correo_fallido: 'Correo sin entregar',
  pendiente_ia_tope: 'Tope de IA',
  pendiente_ia_modelo_sin_precio: 'Modelo de IA sin precio',
  pendiente_ciclo_error: 'Ciclo de facturación',
  pendiente_activacion_pendiente: 'Activación en espera',
};

function iconoDe(type: string): typeof Rocket {
  if (TYPE_ICON[type]) return TYPE_ICON[type];
  if (type.startsWith('pendiente_')) return ListChecks;
  if (type.startsWith('quote_')) return FileText;
  if (type.startsWith('request_')) return Inbox;
  if (/^(ws_|invoice_|portal_invoice_|stripe_)/.test(type)) return Receipt;
  if (type === 'negocio') return Bell;
  return Rocket;
}

/** La API devuelve también la cuenta de las alertas de negocio (solo a la administración). */
type AlertaConCuenta = Alert & { workspace_id?: string | null };

/*
 * Memoizada: la lista se refresca cada 15 s y al resolver una alerta solo debe
 * repintarse esa tarjeta. `onResolve` recibe el id en vez de cerrar sobre él
 * para que la función sea la misma en cada render y el memo sirva de algo.
 */
/** Alertas que se arreglan volviendo a desplegar: llevan el botón a mano. */
const REDESPLEGABLES = new Set(['deploy_interrupted', 'deploy_failed']);

const AlertCard = memo(function AlertCard({
  alert,
  onResolve,
  resolving,
  onDeploy,
  deploying,
  onRollback,
  rollingBack,
}: {
  alert: AlertaConCuenta;
  onResolve: (id: string) => void;
  resolving: boolean;
  onDeploy: (serviceId: string) => void;
  deploying: boolean;
  /** Recibe el despliegue correcto al que volver (`rollback_to`). */
  onRollback: (deploymentId: string) => void;
  rollingBack: boolean;
}) {
  const resolved = !!alert.resolved_at;
  const Icon = iconoDe(alert.type);
  const tone: 'err' | 'warn' | 'info' | 'neutral' = resolved
    ? 'neutral'
    : alert.severity === 'critical'
      ? 'err'
      : alert.severity === 'warning'
        ? 'warn'
        : 'info';
  // El riel de severidad (un filo a la izquierda) codifica la gravedad en forma,
  // no en una caja anidada. El chip la lleva también al icono.
  const rail = { err: 'bg-err', warn: 'bg-warn', info: 'bg-info', neutral: 'bg-line' }[tone];
  const chip = {
    err: 'bg-err/[.14] text-err',
    warn: 'bg-warn/[.14] text-warn',
    info: 'bg-info/[.14] text-info',
    neutral: 'bg-surface2 text-subtle',
  }[tone];

  return (
    <div
      className={cx(
        /*
         * La gravedad se dice DOS veces: el riel de color y el icono teñido.
         * Antes eran cuatro —riel, icono, píldora y fondo rojizo— y una lista
         * de alertas críticas quedaba en un bloque rojo donde ya no destacaba
         * ninguna.
         */
        'relative overflow-hidden rounded-xl border border-line bg-surface p-4 transition-opacity',
        resolved && 'opacity-[.7]',
      )}
    >
      <span aria-hidden className={cx('absolute inset-y-0 left-0 w-[3px]', rail)} />
      <div className="flex items-start gap-3">
        <span className={cx('flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]', chip)}>
          <Icon size={16} strokeWidth={1.9} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 truncate text-sm font-semibold">{alert.title}</span>
          </div>
          {/* El nivel viaja con el tipo, en la línea de contexto: es un dato
              más de la alerta, no una etiqueta que compita con el título. */}
          <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-subtle">
            {!resolved && <span className={cx('font-semibold', SEVERITY_TEXT[alert.severity])}>{SEVERITY_LABEL[alert.severity]}</span>}
            {!resolved && <span className="text-line">·</span>}
            <span>{ALERT_TYPE_LABEL[alert.type] ?? ETIQUETA_NEGOCIO[alert.type] ?? alert.type}</span>
            <span className="text-line">·</span>
            <span className="tnum">{fmtDateTime(alert.ts)}</span>
          </p>
          <p className="mt-2 text-sm leading-relaxed text-sub">{alert.message}</p>
          {alert.explanation && (
            <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-warn/25 bg-warn/[.05] px-3 py-2 text-xs text-sub">
              <Lightbulb size={13} className="mt-px shrink-0 text-warn" />
              <p className="leading-relaxed">{alert.explanation}</p>
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
            {alert.project_id && (
              <Link
                to={`/projects/${alert.project_id}${alert.service_id ? `?s=${alert.service_id}` : ''}`}
                className="tap text-xs font-semibold text-acc-soft hover:underline"
              >
                Ir al servicio
              </Link>
            )}
            {/* Una alerta de negocio no tiene servicio: se resuelve en la cuenta. */}
            {!alert.project_id && alert.workspace_id && (
              <Link to={`/workspaces/${alert.workspace_id}`} className="tap text-xs font-semibold text-acc-soft hover:underline">
                Abrir la cuenta
              </Link>
            )}
            {!resolved && alert.type.startsWith('pendiente_') && (
              <Link to="/" className="tap text-xs font-semibold text-acc-soft hover:underline">
                Ver en Pendiente
              </Link>
            )}
            {/*
             * Si lo que falló volvía a una versión anterior, reintentar es volver
             * a esa versión: «Desplegar» desplegaría la cabeza de la rama, justo
             * lo contrario de lo que se pidió.
             */}
            {!resolved && alert.service_id && REDESPLEGABLES.has(alert.type) && (alert.rollback_to ? (
              <Button
                size="sm"
                variant="secondary"
                className="h-[30px] max-sm:h-10"
                onClick={() => onRollback(alert.rollback_to!)}
                loading={rollingBack}
              >
                <RotateCcw size={12} /> Volver a esta versión
              </Button>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                className="h-[30px] max-sm:h-10"
                onClick={() => onDeploy(alert.service_id!)}
                loading={deploying}
              >
                <Rocket size={12} /> Desplegar
              </Button>
            ))}
            {resolved ? (
              <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-ok">
                <CheckCircle2 size={12} /> Resuelta {fmtDateTime(alert.resolved_at!)}
              </span>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto h-[30px] max-sm:h-10"
                onClick={() => onResolve(alert.id)}
                loading={resolving}
                title="Las alertas se resuelven automáticamente cuando desaparece la causa"
              >
                Marcar como resuelta
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

export default function AlertsPage() {
  const [openOnly, setOpenOnly] = useState(true);
  const toast = useToast();
  const queryClient = useQueryClient();

  // Las activas se consultan siempre: alimentan el contador del control segmentado.
  const active = useQuery({
    queryKey: ['alerts', 'page', true],
    queryFn: () => api.get<{ alerts: AlertaConCuenta[]; unread: number }>(`/alerts?limit=100&open=true`),
    refetchInterval: 15_000,
  });
  const history = useQuery({
    queryKey: ['alerts', 'page', false],
    queryFn: () => api.get<{ alerts: AlertaConCuenta[]; unread: number }>(`/alerts?limit=100&open=false`),
    refetchInterval: 15_000,
    enabled: !openOnly,
  });

  // Volver a desplegar desde la propia alerta (despliegue interrumpido o fallido).
  const deploy = useMutation({
    mutationFn: (serviceId: string) => api.post(`/services/${serviceId}/deploy`, {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
      toast('Despliegue iniciado. La alerta se cerrará automáticamente si termina correctamente.', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Repetir una vuelta atrás que falló o se cortó (rollback a la misma versión).
  const rollback = useMutation({
    mutationFn: (deploymentId: string) => api.post(`/deployments/${deploymentId}/rollback`, {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
      toast('Vuelta a la versión iniciada. La alerta se cerrará automáticamente si termina correctamente.', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const resolve = useMutation({
    mutationFn: (id: string) => api.post(`/alerts/${id}/resolve`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      toast('Alerta resuelta', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  /*
   * El aviso de «configura un canal» solo tiene sentido para quien puede
   * configurarlo y solo mientras no haya ninguno: a un miembro no le sirve, y
   * al admin que ya lo tiene le sobra en cada visita.
   */
  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const isAdmin = me.data?.user?.role === 'admin';
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.get<{ settings: AlertChannels }>('/settings'),
    enabled: !!isAdmin,
    staleTime: 60_000,
  });
  const channels = settings.data?.settings;
  const sinCanal =
    !!isAdmin &&
    !!channels &&
    !channels.alertDiscordUrl &&
    !channels.alertWebhookUrl &&
    !(channels.hasTelegramToken && channels.alertTelegramChat) &&
    !(channels.hasGithubIssuesToken && channels.alertGithubRepo);

  const current = openOnly ? active : history;
  const list = current.data?.alerts ?? [];
  const activeCount = active.data?.alerts.length ?? 0;

  return (
    <div className="mx-auto flex max-w-[880px] flex-col gap-4 px-4 py-7 sm:px-6 sm:py-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Alertas</h1>
          <p className="mt-1.5 text-sm text-sub">
            Caídas, bucles de reinicio, consumo alto de CPU/RAM y despliegues fallidos de todos los proyectos
          </p>
        </div>
        <Segmented
          label="Alertas activas o historial"
          value={openOnly ? 'open' : 'all'}
          onChange={(k) => setOpenOnly(k === 'open')}
          options={[
            {
              key: 'open',
              label: 'Activas',
              badge: activeCount > 0 ? <Chip size="sm" tone="err">{activeCount}</Chip> : undefined,
            },
            { key: 'all', label: 'Historial' },
          ]}
        />
      </div>

      {sinCanal && (
        <p className="text-xs text-subtle">
          Todavía no se envían alertas fuera del panel.{' '}
          <Link to="/settings" className="font-medium text-acc-soft hover:underline">
            Configurar Discord o Telegram
          </Link>
        </p>
      )}

      {/* El otro aviso que sale del panel: el resumen de lo pendiente, cada día. */}
      {isAdmin && <ResumenDiarioAjuste />}

      {current.isLoading && (
        <div aria-busy className="flex flex-col gap-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-28 w-full rounded-xl" />
          ))}
        </div>
      )}

      {current.isError && (
        <div className="card">
          <ErrorState
            title="No se han podido cargar las alertas"
            error={current.error}
            onRetry={() => current.refetch()}
            retrying={current.isFetching}
          />
        </div>
      )}

      {!current.isLoading && !current.isError && list.length === 0 && (
        <div className="card flex flex-col items-center gap-3 py-16 text-center text-sm text-sub">
          {/* Verde solo cuando de verdad se sabe que no hay nada que mirar. */}
          <span aria-hidden className="pulse-soft h-2.5 w-2.5 rounded-full bg-ok" />
          {openOnly ? 'No hay alertas activas.' : 'Todavía no hay alertas registradas.'}
        </div>
      )}

      {/* La clave por vista relanza el escalonado al cambiar Activas ↔ Historial. */}
      <div key={String(openOnly)} className="stagger flex flex-col gap-3">
        {list.map((a) => (
          <AlertCard
            key={a.id}
            alert={a}
            onResolve={resolve.mutate}
            // Solo la alerta que se está resolviendo enseña el spinner; antes lo enseñaban todas a la vez.
            resolving={resolve.isPending && resolve.variables === a.id}
            onDeploy={deploy.mutate}
            deploying={deploy.isPending && deploy.variables === a.service_id}
            onRollback={rollback.mutate}
            rollingBack={rollback.isPending && rollback.variables === a.rollback_to}
          />
        ))}
      </div>
    </div>
  );
}
