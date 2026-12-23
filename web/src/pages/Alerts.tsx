import { memo, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { Archive, Bell, Check, Cpu, FileText, Inbox, ListChecks, MemoryStick, Power, Receipt, RefreshCw, Rocket, RotateCcw, SearchX } from 'lucide-react';
import { GrupoAlertas, agruparAlertas } from '../alertas';
import { api } from '../api';
import { coincide } from '../busqueda';
import { BarraLista, Buscador, FiltroUnico, useBusqueda, useParametro } from '../components/listas';
import { ResumenDiarioAjuste } from '../components/pendientes/ResumenDiarioAjuste';
import { Button, Chip, EmptyState, ErrorState, PageHeader, Segmented, Skeleton, StatusBadge, useToast } from '../components/ui';
import { Alert, Me } from '../types';
import { cx, EMPTY_LIST, fmtDateTime, SEVERITY_LABEL, Severity, timeAgo, tipoAlerta } from '../utils';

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

function iconoDe(type: string): typeof Rocket {
  if (TYPE_ICON[type]) return TYPE_ICON[type];
  if (type.startsWith('pendiente_')) return ListChecks;
  if (type.startsWith('quote_')) return FileText;
  if (type.startsWith('request_')) return Inbox;
  if (/^(ws_|invoice_|portal_invoice_|stripe_|overdue_)/.test(type)) return Receipt;
  if (type === 'negocio') return Bell;
  return Rocket;
}

/** La API devuelve también la cuenta de las alertas de negocio (solo a la administración). */
type AlertaConCuenta = Alert & { workspace_id?: string | null };

/** Alertas que se arreglan volviendo a desplegar: llevan el botón a mano. */
const REDESPLEGABLES = new Set(['deploy_interrupted', 'deploy_failed']);

/** Lo que se puede hacer con una alerta. Las funciones no cambian entre renders: las tarjetas van memoizadas. */
interface Acciones {
  onResolve: (id: string) => void;
  onDeploy: (serviceId: string) => void;
  /** Recibe el despliegue correcto al que volver (`rollback_to`). */
  onRollback: (deploymentId: string) => void;
}

/** Adónde lleva una alerta: a su servicio, a la cuenta (las de negocio no tienen servicio) o a «Pendiente». */
function destinoDe(alert: AlertaConCuenta): { to: string; texto: string } | null {
  if (alert.project_id) return { to: `/projects/${alert.project_id}${alert.service_id ? `?s=${alert.service_id}` : ''}`, texto: 'Ir al servicio' };
  if (alert.workspace_id) return { to: `/workspaces/${alert.workspace_id}`, texto: 'Abrir la cuenta' };
  if (!alert.resolved_at && alert.type.startsWith('pendiente_')) return { to: '/', texto: 'Ver en Pendiente' };
  return null;
}

/**
 * Si lo que falló volvía a una versión anterior, reintentar es volver a esa
 * versión: «Desplegar» desplegaría la cabeza de la rama, justo lo contrario de
 * lo que se pidió.
 */
function BotonReintentar({ alert, onDeploy, onRollback, ocupada }: { alert: AlertaConCuenta; ocupada: boolean } & Pick<Acciones, 'onDeploy' | 'onRollback'>) {
  if (alert.resolved_at || !alert.service_id || !REDESPLEGABLES.has(alert.type)) return null;
  const vuelta = alert.rollback_to;
  return (
    <Button
      size="sm"
      variant="secondary"
      className="h-[30px] max-sm:h-10"
      onClick={() => (vuelta ? onRollback(vuelta) : onDeploy(alert.service_id!))}
      loading={ocupada}
    >
      {vuelta ? <RotateCcw size={12} /> : <Rocket size={12} />} {vuelta ? 'Volver a esta versión' : 'Desplegar'}
    </Button>
  );
}

/*
 * La gravedad se dice dos veces: el filo de color y el icono teñido. Con más
 * señales (píldora, fondo), una lista de alertas graves quedaba en un bloque
 * rojo donde ya no destacaba ninguna.
 */
const TONO: Record<string, { filo: string; icono: string }> = {
  critical: { filo: 'bg-err', icono: 'bg-err/[.14] text-err' },
  warning: { filo: 'bg-warn', icono: 'bg-warn/[.14] text-warn' },
  info: { filo: 'bg-info', icono: 'bg-info/[.14] text-info' },
};

function Marco({ severity, type, children }: { severity: string; type: string; children: React.ReactNode }) {
  const Icon = iconoDe(type);
  const tono = TONO[severity] ?? TONO.info;
  return (
    <section className="relative flex items-start gap-3 overflow-hidden rounded-xl border border-line bg-surface p-4">
      <span aria-hidden className={cx('absolute inset-y-0 left-0 w-[3px]', tono.filo)} />
      <span aria-hidden className={cx('flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]', tono.icono)}>
        <Icon size={16} strokeWidth={1.9} />
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </section>
  );
}

const Gravedad = ({ severity }: { severity: Severity }) => <span className={cx('font-semibold', SEVERITY_TEXT[severity])}>{SEVERITY_LABEL[severity]}</span>;

/**
 * Una alerta suelta. Memoizada: la lista se refresca cada 15 s y al resolver una
 * solo debe repintarse esa. `onResolve` recibe el id en vez de cerrar sobre él
 * para que la función sea la misma en cada render y el memo sirva de algo.
 */
const AlertCard = memo(function AlertCard({ alert, resolving, reintentando, ...acciones }: { alert: AlertaConCuenta; resolving: boolean; reintentando: boolean } & Acciones) {
  const destino = destinoDe(alert);
  const tipo = tipoAlerta(alert.type);
  return (
    <Marco severity={alert.severity} type={alert.type}>
      <h2 className="break-words text-sm font-semibold leading-5">{alert.title}</h2>
      <p className="mt-0.5 text-xs text-subtle">
        <Gravedad severity={alert.severity} />
        {/* El tipo solo aporta algo si el título no lo dice ya. */}
        {!alert.title.toLowerCase().startsWith(tipo.toLowerCase()) && ` · ${tipo}`} · <span className="tnum">{fmtDateTime(alert.ts)}</span>
      </p>
      <p className="mt-2 max-w-[78ch] break-words text-pretty text-sm leading-relaxed text-sub">{alert.message}</p>
      {alert.explanation && <p className="mt-1 max-w-[88ch] break-words text-pretty text-xs leading-relaxed text-subtle">{alert.explanation}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {destino && (
          <Link to={destino.to} className="tap text-xs font-semibold text-acc-soft hover:underline">
            {destino.texto}
          </Link>
        )}
        <BotonReintentar alert={alert} ocupada={reintentando} {...acciones} />
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-[30px] max-sm:h-10"
          onClick={() => acciones.onResolve(alert.id)}
          loading={resolving}
          title="Las alertas se resuelven automáticamente cuando desaparece la causa"
        >
          Marcar como resuelta
        </Button>
      </div>
    </Marco>
  );
});

/** Cuántas filas enseña un grupo sin desplegar. */
const A_LA_VISTA = 5;

/** Varias alertas del mismo tipo: el asunto y el consejo, una vez, y debajo a quién afecta. */
function GrupoDeAlertas({ grupo, resolviendo, reintentando, ...acciones }: { grupo: GrupoAlertas<AlertaConCuenta>; resolviendo: string | null; reintentando: (a: AlertaConCuenta) => boolean } & Acciones) {
  const [todas, setTodas] = useState(false);
  const resto = grupo.alertas.length - A_LA_VISTA;
  // Por una sola fila de más no merece la pena un botón que ocupa lo mismo.
  const visibles = todas || resto <= 1 ? grupo.alertas : grupo.alertas.slice(0, A_LA_VISTA);
  return (
    <Marco severity={grupo.severity} type={grupo.type}>
      <h2 className="text-sm font-semibold leading-5">
        {tipoAlerta(grupo.type)} <span className="ml-0.5 font-medium text-subtle tnum">{grupo.alertas.length}</span>
      </h2>
      <p className="mt-0.5 text-xs">
        <Gravedad severity={grupo.severity} />
      </p>
      {grupo.mensaje && <p className="mt-2 max-w-[78ch] text-pretty text-sm leading-relaxed text-sub">{grupo.mensaje}</p>}
      {grupo.consejo && <p className="mt-1 max-w-[88ch] text-pretty text-xs leading-relaxed text-subtle">{grupo.consejo}</p>}
      {/* En el móvil, las filas aprovechan también el ancho del icono. */}
      <ul className="mt-2.5 divide-y divide-line border-t border-line max-sm:-ml-12">
        {visibles.map((a, i) => {
          const destino = destinoDe(a);
          return (
            <li key={a.id} className="relative flex min-h-11 items-center gap-x-3 py-1.5 max-sm:flex-wrap">
              {/* En el móvil el texto va a todo el ancho: con el nombre del servicio solo no se sabe de qué proyecto es. */}
              <div className="min-w-0 flex-1 max-sm:basis-full lg:flex lg:items-baseline lg:gap-3">
                {destino ? (
                  // El enlace se estira a toda la fila; los botones van por encima.
                  <Link to={destino.to} className="block truncate text-sm font-medium text-txt after:absolute after:inset-0 hover:underline lg:shrink-0 lg:max-w-[50%]">
                    {grupo.asuntos[i]}
                  </Link>
                ) : (
                  <span className="block truncate text-sm font-medium text-txt lg:shrink-0 lg:max-w-[50%]">{grupo.asuntos[i]}</span>
                )}
                {!grupo.mensaje && (
                  <span className="line-clamp-2 break-words text-xs text-subtle lg:line-clamp-1 lg:min-w-0" title={a.message}>
                    {a.message}
                  </span>
                )}
              </div>
              <span className="shrink-0 text-xs text-subtle tnum max-sm:flex-1" title={fmtDateTime(a.ts)}>
                {timeAgo(a.ts)}
              </span>
              <span className="relative z-10 -mr-2 flex shrink-0 items-center gap-1">
                <BotonReintentar alert={a} ocupada={reintentando(a)} {...acciones} />
                <Button
                  size="sm"
                  variant="ghost"
                  className="w-8 !px-0 max-sm:h-10 max-sm:w-10"
                  onClick={() => acciones.onResolve(a.id)}
                  loading={resolviendo === a.id}
                  title="Marcar como resuelta"
                  aria-label={`Marcar como resuelta: ${grupo.asuntos[i]}`}
                >
                  {resolviendo !== a.id && <Check size={15} className="shrink-0" />}
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
      {visibles.length < grupo.alertas.length && (
        <button type="button" onClick={() => setTodas(true)} className="tap mt-2 text-xs font-semibold text-acc-soft hover:underline max-sm:-ml-12">
          Ver {resto} más
        </button>
      )}
    </Marco>
  );
}

/** El historial: qué pasó, a quién y si sigue abierta. Sin el consejo, que ya no hace falta. */
function FilaHistorial({ alert }: { alert: AlertaConCuenta }) {
  const destino = destinoDe(alert);
  return (
    <li className={cx('relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 px-4 py-3', destino && 'hover:bg-surface2/60')}>
      {destino ? (
        <Link to={destino.to} className="line-clamp-2 break-words text-sm font-medium text-txt after:absolute after:inset-0 lg:line-clamp-1">
          {alert.title}
        </Link>
      ) : (
        <span className="line-clamp-2 break-words text-sm font-medium text-txt lg:line-clamp-1">{alert.title}</span>
      )}
      <span className="text-right text-xs leading-5 text-subtle tnum">{fmtDateTime(alert.ts)}</span>
      <span className="line-clamp-2 break-words text-xs text-subtle lg:line-clamp-1" title={alert.message}>
        {alert.message}
      </span>
      <span className="flex justify-end self-start" title={alert.resolved_at ? `Resuelta el ${fmtDateTime(alert.resolved_at)}` : undefined}>
        <StatusBadge tone={alert.resolved_at ? 'ok' : alert.severity === 'critical' ? 'err' : 'warn'} label={alert.resolved_at ? 'Resuelta' : 'Activa'} />
      </span>
    </li>
  );
}

/** A partir de cuántas alertas compensa la barra de búsqueda. */
const CON_BARRA = 10;
const GRAVEDADES: Severity[] = ['critical', 'warning', 'info'];
const GRAVEDAD_PLURAL: Record<Severity, string> = { critical: 'Críticas', warning: 'Advertencias', info: 'Informativas' };

export default function AlertsPage() {
  const [ver, setVer] = useParametro('ver');
  const openOnly = ver !== 'historial';
  const [pedida, setGravedad] = useParametro('gravedad');
  const gravedad = GRAVEDADES.find((g) => g === pedida) ?? '';
  const [texto, setTexto] = useBusqueda();
  const [, setParams] = useSearchParams();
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
  const list = current.data?.alerts ?? EMPTY_LIST;
  const activeCount = active.data?.alerts.length ?? 0;

  const encontradas = useMemo(() => list.filter((a: AlertaConCuenta) => coincide([a.title, a.message, tipoAlerta(a.type)], texto)), [list, texto]);
  const visibles = useMemo(() => (gravedad ? encontradas.filter((a) => a.severity === gravedad) : encontradas), [encontradas, gravedad]);
  const grupos = useMemo(() => agruparAlertas(visibles), [visibles]);
  // Con una sola gravedad en la lista, elegirla no cambiaría nada.
  const gravedades = GRAVEDADES.filter((g) => list.some((a: AlertaConCuenta) => a.severity === g));
  const conBarra = list.length >= CON_BARRA || !!texto || !!gravedad;
  const barra = conBarra && (
    <BarraLista
      filtros={
        gravedades.length > 1 ? (
          <FiltroUnico
            etiqueta="Gravedad"
            valor={gravedad}
            onChange={setGravedad}
            opciones={[
              { key: '', label: 'Todas', cuenta: encontradas.length },
              ...gravedades.map((g) => ({ key: g, label: GRAVEDAD_PLURAL[g], cuenta: encontradas.filter((a) => a.severity === g).length })),
            ]}
          />
        ) : undefined
      }
    >
      <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar en las alertas" marcador="Alerta, cliente o servicio" className={cx(gravedades.length < 2 && 'lg:!max-w-none')} />
    </BarraLista>
  );
  const acciones: Acciones = { onResolve: resolve.mutate, onDeploy: deploy.mutate, onRollback: rollback.mutate };
  // Solo la alerta sobre la que se actúa enseña el indicador de carga.
  const resolviendo = resolve.isPending ? resolve.variables : null;
  const reintentando = (a: AlertaConCuenta) =>
    a.rollback_to ? rollback.isPending && rollback.variables === a.rollback_to : deploy.isPending && deploy.variables === a.service_id;

  return (
    <div className="mx-auto flex max-w-[1120px] flex-col gap-4 px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        title="Alertas"
        actions={
          <Segmented
            label="Alertas activas o historial"
            value={openOnly ? 'open' : 'all'}
            onChange={(k) => setVer(k === 'open' ? '' : 'historial')}
            options={[
              {
                key: 'open',
                label: 'Activas',
                badge: activeCount > 0 ? <span className="text-subtle tnum">{activeCount}</span> : undefined,
              },
              { key: 'all', label: 'Historial' },
            ]}
          />
        }
      />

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

      {openOnly && barra}

      {list.length > 0 && visibles.length === 0 && (
        <div className="card">
          <EmptyState icon={<SearchX size={22} />} title="Ninguna alerta coincide" action={<Button variant="secondary" size="sm" onClick={() => setParams(openOnly ? {} : { ver: 'historial' }, { replace: true })}>Quitar los filtros</Button>} />
        </div>
      )}

      {/* La clave por vista relanza el escalonado al cambiar Activas ↔ Historial. */}
      {openOnly ? (
        <div key="activas" className="stagger flex flex-col gap-3">
          {grupos.map((g) =>
            g.alertas.length > 1 ? (
              <GrupoDeAlertas key={g.clave} grupo={g} resolviendo={resolviendo} reintentando={reintentando} {...acciones} />
            ) : (
              <AlertCard key={g.clave} alert={g.alertas[0]} resolving={resolviendo === g.alertas[0].id} reintentando={reintentando(g.alertas[0])} {...acciones} />
            ),
          )}
        </div>
      ) : (
        list.length > 0 && (
          <div className="card overflow-hidden">
            {barra && <div className="border-b border-line px-4 py-3">{barra}</div>}
            <ul className="divide-y divide-line">
              {visibles.map((a) => (
                <FilaHistorial key={a.id} alert={a} />
              ))}
            </ul>
          </div>
        )
      )}

      {/* Lo que sale del panel va al final: primero, lo que está pasando. */}
      {sinCanal && (
        <p className="text-xs text-subtle">
          Todavía no se envían alertas fuera del panel.{' '}
          <Link to="/settings" className="font-medium text-acc-soft hover:underline">
            Configurar Discord o Telegram
          </Link>
        </p>
      )}
      {isAdmin && <ResumenDiarioAjuste />}
    </div>
  );
}
