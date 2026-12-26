import { memo } from 'react';
import { Globe } from 'lucide-react';
import { dominioPrincipal } from '../dominios';
import { useRootDomain } from '../hooks';
import { useServiceLive } from '../livemetrics';
import { ActiveDeploy, Service } from '../types';
import { cx, DEPLOY_STATUS_LABEL, fmtBytes, fmtCores, fmtMb, fmtNucleos, fmtNum, serviceStatus } from '../utils';
import { esWebSubida } from '../webEstatica';
import { DeploySweep } from './DeployBadge';
import { ModuleChip, moduleKind } from './ModuleIcon';
import { StatusBadge } from './ui';

const TEMPLATE_LABEL: Record<string, string> = {
  postgres: 'PostgreSQL',
  redis: 'Redis',
  mysql: 'MySQL',
  mongo: 'MongoDB',
  minio: 'MinIO',
};

/** Fracción del límite de CPU a partir de la cual el dato se marca en aviso. */
const CPU_ALERT = 0.9;

/**
 * Memoizada, y con las métricas en vivo leídas por suscripción propia
 * (`useServiceLive`): el stream llega cada 2,5 s y, con la foto entera como
 * prop, volvía a pintar las veinte tarjetas de la rejilla aunque solo cambiara
 * una cifra en dos —en un móvil se notaba al hacer scroll—. Ahora cada tarjeta
 * se repinta solo cuando cambia SU servicio. `onSelect` recibe el id para que
 * el padre pueda pasar siempre la misma función.
 */
const ServiceCard = memo(function ServiceCard({
  service,
  alertCount = 0,
  deploy = null,
  selected,
  onSelect,
}: {
  service: Service;
  alertCount?: number;
  /** Despliegue vivo del servicio, si lo hay. */
  deploy?: ActiveDeploy | null;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const metrics = useServiceLive(service.id);
  const state = metrics?.state ?? service.runtime?.state ?? 'unknown';
  // El estado vivo viene del stream; el porqué (código de salida, parada
  // manual) viaja con el servicio. Juntos distinguen «parado» de «caído».
  const status = serviceStatus(state, { exitCode: service.runtime?.exitCode, stoppedAt: service.stopped_at });
  const stats = metrics?.stats ?? null;
  /*
   * Docker cuenta la CPU con 100 = un núcleo, así que un servicio de cuatro
   * núcleos a tope reporta 400. La tarjeta lo pintaba como «400 %» sobre una
   * barra tope 100 y saltaba a aviso a partir de 0,9 núcleos. Ahora va en
   * núcleos, como en el resto de la aplicación, y el umbral es relativo al
   * límite reservado.
   */
  const limiteCpu = service.config.cpus ?? null;
  const limiteMem = service.config.memoryMb ?? null;
  const cpuEnAviso = !!(stats && limiteCpu && stats.cpuPercent / 100 >= limiteCpu * CPU_ALERT);
  const isDb = service.type === 'database';
  // El principal (el de PUBLIC_URL), no el primero guardado: un servicio con
  // el orden antiguo enseñaba el dominio sin www o el subdominio generado.
  const domains = !isDb ? service.config.domains ?? [] : [];
  const rootDomain = useRootDomain(domains.length > 1);
  const domain = dominioPrincipal(domains, rootDomain) ?? undefined;
  const subtitle = isDb
    ? `${(TEMPLATE_LABEL[service.config.template] ?? service.config.template).toLowerCase()}:${service.config.version}`
    : esWebSubida(service)
      ? 'Web estática'
      : service.type === 'image'
        ? service.config.image ?? ''
        : service.config.repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//, '');
  const apagado = status.kind === 'stopped' || status.kind === 'none';

  return (
    <button
      type="button"
      onClick={() => onSelect(service.id)}
      aria-pressed={selected}
      className={cx(
        'group relative flex flex-col rounded-xl border px-4 py-3 text-left',
        selected
          ? 'border-txt bg-surface ring-1 ring-txt'
          : cx(
              'card-hover lit lit-bajo bg-surface',
              /*
               * El borde de color se reserva para lo que hay que encontrar de un
               * vistazo en una rejilla de veinte tarjetas: lo caído y lo que
               * tiene alertas. Un servicio parado adrede no pide atención, así
               * que va con el borde de siempre y la chapa en gris.
               */
              status.kind === 'down' || alertCount > 0
                ? 'border-err/40'
                : status.tone === 'warn'
                  ? 'border-warn/35'
                  : 'border-line',
            ),
      )}
    >
      {/* La cinta va antes que la chapa de alertas para que esta pinte encima. */}
      {deploy && <DeploySweep />}
      {/* El nombre reserva un mínimo: si las chapas no caben en lo que sobra,
          bajan de línea en vez de dejar el título en cuatro letras. */}
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1.5">
        <div className="flex min-w-[9rem] flex-1 items-center gap-2.5">
          {/* Un servicio parado se apaga también en el logo: la rejilla dice
              de un barrido qué está en pie sin leer ninguna chapa. */}
          <ModuleChip kind={moduleKind(service)} size={36} className={cx(apagado && 'opacity-55 saturate-50')} />
          <div className="min-w-0">
            <h3 className={cx('truncate text-base font-semibold leading-5', apagado ? 'text-sub' : 'text-txt')}>{service.name}</h3>
            <p className="truncate text-xs text-subtle">{subtitle}</p>
          </div>
        </div>
        {/* Las chapas ceden y se envuelven en vez de aplastar el nombre: en la
            columna más estrecha el título llegaba a quedarse en cuatro letras. */}
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {alertCount > 0 && (
            <StatusBadge
              size="sm"
              tone="err"
              title={alertCount === 1 ? '1 alerta abierta' : `${alertCount} alertas abiertas`}
              label={<><span className="tnum">{alertCount}</span> {alertCount === 1 ? 'alerta' : 'alertas'}</>}
            />
          )}
          {/*
           * La fase del despliegue se suma al estado, no lo sustituye: mientras
           * sale una versión —que es justo cuando más importa— la tarjeta dejaba
           * de decir si el servicio seguía en pie.
           */}
          {deploy && <StatusBadge size="sm" tone="info" pulse label={DEPLOY_STATUS_LABEL[deploy.status]} />}
          {/*
           * Cambios guardados (variables propias o compartidas, ajustes) que el
           * último despliegue no lleva. Tiene que verse en la rejilla: tras
           * cambiar una variable compartida, cerrar el panel no aplica nada.
           * Con un despliegue en marcha sobra: esos cambios ya van en él.
           */}
          {service.pendingChanges && !deploy && (
            <StatusBadge size="sm" tone="warn" title="Hay cambios guardados que se aplicarán en el próximo despliegue" label="Sin desplegar" />
          )}
          {/* El skyway.json pide algo que tiene que aprobar alguien (Variables → Integraciones). */}
          {(service.config.integrationsPending?.length ?? 0) > 0 && (
            <StatusBadge size="sm" tone="warn" title={`Cambios pendientes de aprobar: ${service.config.integrationsPending!.join(', ')}`} label="Pendiente de aprobar" />
          )}
          <StatusBadge
            tone={status.tone}
            label={status.label}
            pulse={status.pulse}
            title={status.detail}
            replicas={metrics?.replicas}
          />
        </div>
      </div>

      {/*
        * Un filo separa quién es el servicio de cómo va, y la telemetría se
        * reparte en dos columnas fijas: así CPU y RAM caen en la misma vertical
        * en todas las tarjetas de la rejilla y se pueden comparar de un barrido,
        * en vez de bailar según lo largo que sea cada valor.
        */}
      <div className="mt-3 grid grid-cols-2 gap-x-4 text-sm text-sub">
        {stats ? (
          <>
            <span
              className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap"
              title={limiteCpu ? `CPU: ${fmtCores(stats.cpuPercent)} de ${limiteCpu} reservados` : `CPU: ${fmtCores(stats.cpuPercent)}`}
            >
              <span className="text-subtle">CPU</span>
              <span className={cx('tnum font-medium', cpuEnAviso ? 'font-semibold text-warn' : 'text-txt')}>
                {fmtNucleos(stats.cpuPercent / 100)}
                {limiteCpu && <span className="font-normal text-subtle">/{fmtNum(limiteCpu)}</span>}
              </span>
              {/* La barra solo aparece cuando hay un límite contra el que medir:
                  sin denominador honesto es un adorno que además mentía. */}
              {limiteCpu && (
                <span className="inline-flex h-1.5 w-10 overflow-hidden rounded-full bg-surface3">
                  <span
                    className={cx('h-full w-full origin-left rounded-full transition-transform duration-[--dur-3]', cpuEnAviso ? 'bg-warn' : 'bg-chart')}
                    style={{ transform: `scaleX(${Math.min(1, Math.max(0.08, stats.cpuPercent / 100 / limiteCpu))})` }}
                  />
                </span>
              )}
            </span>
            <span
              className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap"
              title={limiteMem ? `RAM: ${fmtBytes(stats.memUsage)} de ${fmtMb(limiteMem)}` : `RAM: ${fmtBytes(stats.memUsage)}`}
            >
              <span className="text-subtle">RAM</span>
              <span className="tnum font-medium text-txt">
                {fmtBytes(stats.memUsage)}
                {/* Sin su techo, «412 MB» no dice si sobra o falta. */}
                {limiteMem && <span className="font-normal text-subtle">/{fmtMb(limiteMem)}</span>}
              </span>
            </span>
          </>
        ) : (
          /* Sin métricas no es un misterio: el hueco dice por qué. */
          <span className="col-span-2 text-subtle">
            {status.kind === 'stopped'
              ? status.detail
                ? `Detenido · ${status.detail}`
                : 'Detenido · no consume recursos'
              : status.kind === 'down'
                ? status.detail
                  ? `Interrumpido · ${status.detail}`
                  : 'Interrumpido'
                : state === 'not_created'
                  ? 'Sin desplegar'
                  : 'Sin métricas'}
          </span>
        )}
      </div>

      {domain && (
        <span className="mt-3 flex min-w-0 items-center gap-1.5 border-t border-line pt-3 text-sm text-sub" title={`Dominio: ${domain}`}>
          <Globe size={11} className="shrink-0 text-subtle" aria-hidden />
          <span className="truncate">{domain}</span>
        </span>
      )}
    </button>
  );
});

export default ServiceCard;
