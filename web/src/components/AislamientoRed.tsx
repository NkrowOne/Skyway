import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Network, X } from 'lucide-react';
import { api } from '../api';
import { Project } from '../types';
import { Button, Chip, ConfirmModal, ErrorState, Skeleton, Toggle, useToast } from './ui';

interface ServicioPublicado {
  serviceId: string;
  service: string;
  projectId: string;
  project: string;
  red: 'propia' | 'compartida' | 'mixta';
  pendiente: boolean;
  enMarcha: boolean;
  plataforma: boolean;
}

interface ResultadoMigracion {
  serviceId: string;
  service: string;
  project: string;
  estado: 'ok' | 'fallo' | 'omitido';
  detalle: string | null;
}

interface EstadoAislamiento {
  docker: boolean;
  activo: boolean;
  traefik: { contenedor: string; encontrado: boolean; redes: string[]; sinConectar: string[]; sinReenvio: boolean } | null;
  servicios: ServicioPublicado[];
  plataforma: { projectId: string; project: string; motivo: 'mailway' | 'elegido' | 'usa_mailway' }[];
  pendientes: number;
  detenidos: number;
  avisos: string[];
  migracion: {
    enCurso: boolean;
    total: number;
    hechos: number;
    actual: string | null;
    resultados: ResultadoMigracion[];
  };
}

/** Lo que se confirma en el diálogo antes de cambiar nada. */
type Confirmacion =
  | { tipo: 'aplicar'; serviceIds?: string[]; cuantos: number; nombre?: string }
  | { tipo: 'desactivar' }
  | { tipo: 'plataforma'; projectId: string; nombre: string };

const MOTIVO: Record<EstadoAislamiento['plataforma'][number]['motivo'], string> = {
  mailway: 'Es el proyecto del panel de Mailway.',
  elegido: 'Marcado por un administrador.',
  usa_mailway: 'Uno de sus servicios se conecta a un contenedor de Mailway.',
};

function cuenta(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * Ajustes → Aislamiento de red. Cada proyecto publica sus servicios por una
 * red propia que solo comparte con Traefik; los que se desplegaron antes
 * siguen en la red compartida hasta que se vuelven a desplegar. Esta vista
 * dice cuáles faltan y los pasa, de uno en uno y sin compilar.
 */
export default function AislamientoRed() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [confirmacion, setConfirmacion] = useState<Confirmacion | null>(null);
  const [elegido, setElegido] = useState('');

  const estado = useQuery({
    queryKey: ['aislamientoRed'],
    queryFn: () => api.get<EstadoAislamiento>('/system/red'),
    retry: false,
    // Con un cambio de red en curso, el avance se sigue de cerca.
    refetchInterval: (q) => (q.state.data?.migracion.enCurso ? 2000 : 60_000),
  });
  const proyectos = useQuery({
    queryKey: ['projects'],
    queryFn: () => api.get<{ projects: Project[] }>('/projects'),
    staleTime: 30_000,
  });

  const guardar = (data: EstadoAislamiento) => {
    queryClient.setQueryData(['aislamientoRed'], data);
    setConfirmacion(null);
  };
  const error = (err: Error) => toast(err.message, 'err');

  const cambiar = useMutation({
    mutationFn: (body: { aislamiento?: boolean; plataforma?: string[] }) => api.put<EstadoAislamiento>('/system/red', body),
    onSuccess: (data) => {
      guardar(data);
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
    },
    onError: error,
  });
  const aplicar = useMutation({
    mutationFn: (serviceIds?: string[]) =>
      api.post<{ total: number; estado: EstadoAislamiento }>('/system/red/aplicar', serviceIds ? { serviceIds } : {}),
    onSuccess: (res) => {
      guardar(res.estado);
      if (res.total === 0) toast('No hay ningún servicio que cambiar de red.', 'info');
    },
    onError: error,
  });

  if (estado.isLoading) return <Skeleton className="h-24 w-full rounded-lg" />;
  if (estado.isError || !estado.data) {
    return (
      <ErrorState
        compact
        className="rounded-lg border border-dashed border-line"
        title="No se ha podido comprobar el aislamiento de red"
        error={estado.error}
        onRetry={() => estado.refetch()}
        retrying={estado.isFetching}
      />
    );
  }

  const { docker, activo, traefik, servicios, plataforma, pendientes, detenidos, avisos, migracion } = estado.data;
  const enMarcha = servicios.filter((s) => s.pendiente && s.enMarcha);
  const parados = servicios.filter((s) => s.pendiente && !s.enMarcha);
  const elegidos = plataforma.filter((p) => p.motivo === 'elegido').map((p) => p.projectId);
  const candidatos = (proyectos.data?.projects ?? [])
    .filter((p) => !plataforma.some((x) => x.projectId === p.id))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const ocupado = cambiar.isPending || aplicar.isPending || migracion.enCurso;
  const destino = activo ? 'la red de su proyecto' : 'la red compartida';
  const problemas = migracion.resultados.filter((r) => r.estado !== 'ok');

  const confirmar = () => {
    if (!confirmacion) return;
    if (confirmacion.tipo === 'aplicar') aplicar.mutate(confirmacion.serviceIds);
    else if (confirmacion.tipo === 'desactivar') cambiar.mutate({ aislamiento: false });
    else cambiar.mutate({ plataforma: [...elegidos, confirmacion.projectId] });
  };

  const dialogo: { title: string; message: string; label: string; variant: 'primary' | 'danger' } | null = !confirmacion
    ? null
    : confirmacion.tipo === 'aplicar'
      ? {
          title: activo ? 'Aislar servicios' : 'Volver a la red compartida',
          message:
            `${confirmacion.nombre ? `El servicio «${confirmacion.nombre}» se volverá` : `${cuenta(confirmacion.cuantos, 'servicio se volverá', 'servicios se volverán')}`} a desplegar con la imagen que ya ` +
            `${confirmacion.cuantos === 1 ? 'tiene' : 'tienen'} en marcha, sin compilar${confirmacion.cuantos === 1 ? '' : ' y de uno en uno'}, para pasar a ${destino}. ` +
            'Los servicios «sin corte» siguen atendiendo durante el cambio: al retirar la copia anterior, alguna petición puede tardar unos segundos y, ' +
            'con mucho tráfico, perderse alguna. Los de «una sola copia» tienen la breve interrupción de cualquier despliegue.',
          label: activo ? 'Aislar' : 'Cambiar de red',
          variant: 'primary',
        }
      : confirmacion.tipo === 'desactivar'
        ? {
            title: 'Desactivar el aislamiento de red',
            message:
              'Los próximos despliegues publicarán los servicios en la red compartida, donde los contenedores de un proyecto alcanzan ' +
              'los puertos de los contenedores de otros proyectos y el panel sin pasar por Traefik. Los servicios ya desplegados no cambian ' +
              'hasta que se vuelva a desplegar.',
            label: 'Desactivar',
            variant: 'danger',
          }
        : {
            title: 'Mantener en la red de plataforma',
            message:
              `Los servicios con dominio de «${confirmacion.nombre}» se conectarán a la red de plataforma, donde alcanzan el panel, ` +
              'Traefik y los contenedores de Mailway. Hazlo solo con proyectos de la propia plataforma, nunca con el de un cliente.',
            label: 'Mantener en la red de plataforma',
            variant: 'danger',
          };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3 rounded-lg border border-line bg-bg px-3.5 py-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
            Una red por proyecto
            <Chip size="sm" tone={activo ? 'ok' : 'warn'} dot>
              {activo ? 'Activo' : 'Desactivado'}
            </Chip>
          </p>
          <p className="mt-1 text-xs text-subtle">
            {activo
              ? 'Cada despliegue publica el servicio en la red de su proyecto, que solo comparte con Traefik.'
              : 'Los despliegues publican los servicios en la red compartida, sin aislar unos proyectos de otros.'}
          </p>
        </div>
        <Toggle
          checked={activo}
          disabled={ocupado}
          label="Aislamiento de red entre proyectos"
          onChange={(v) => (v ? cambiar.mutate({ aislamiento: true }) : setConfirmacion({ tipo: 'desactivar' }))}
        />
      </div>

      {!docker && (
        <p className="rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs text-warn">
          Docker no está disponible: no se puede comprobar en qué red está cada servicio.
        </p>
      )}
      {avisos.map((a) => (
        <p key={a} className="rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs text-warn">
          {a}
        </p>
      ))}
      {docker && traefik && !traefik.encontrado && (
        <p className="rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs text-warn">
          No se ha encontrado el contenedor de Traefik («{traefik.contenedor}»): no se le puede conectar a las redes de los proyectos.
        </p>
      )}
      {docker && traefik?.encontrado && !traefik.sinReenvio && (
        <p className="rounded-lg border border-line bg-bg px-3 py-2 text-xs text-subtle">
          Traefik aún no tiene desactivado el reenvío entre sus redes. Ejecuta <span className="font-mono">skyway update</span> en el
          servidor para aplicar el <span className="font-mono">docker-compose.yml</span> actual.
        </p>
      )}

      {migracion.enCurso && (
        <div className="rounded-lg border border-line bg-bg px-3.5 py-3 text-xs" role="status">
          <p className="font-medium text-txt">
            Cambiando de red: {migracion.hechos} de {migracion.total}
          </p>
          {migracion.actual && <p className="mt-1 truncate text-subtle">Desplegando {migracion.actual}…</p>}
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface2">
            <div className="h-full rounded-full bg-acc transition-[width]" style={{ width: `${Math.round((migracion.hechos / Math.max(1, migracion.total)) * 100)}%` }} />
          </div>
        </div>
      )}
      {!migracion.enCurso && problemas.length > 0 && (
        <div className="rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs text-warn">
          <p className="font-medium">En el último cambio de red, {cuenta(problemas.length, 'servicio no ha cambiado', 'servicios no han cambiado')}:</p>
          <ul className="mt-1 flex flex-col gap-0.5">
            {problemas.map((r) => (
              <li key={r.serviceId} className="break-words">
                {r.project} / {r.service}: {r.detalle ?? (r.estado === 'fallo' ? 'el despliegue ha fallado.' : 'omitido.')}
              </li>
            ))}
          </ul>
        </div>
      )}

      {docker && enMarcha.length === 0 && !migracion.enCurso ? (
        <p className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-line px-3.5 py-4 text-center text-xs text-subtle">
          <CheckCircle2 size={13} aria-hidden className="shrink-0 text-ok" />
          {activo
            ? 'Todos los servicios con dominio en marcha están en la red de su proyecto.'
            : 'Todos los servicios con dominio en marcha están en la red compartida.'}
        </p>
      ) : (
        enMarcha.length > 0 && (
          <>
            <div className="overflow-hidden rounded-lg border border-line">
              {enMarcha.map((s) => (
                <div key={s.serviceId} className="flex items-center gap-3 border-b border-line/60 bg-bg px-3.5 py-2 text-xs last:border-b-0">
                  <AlertTriangle size={13} aria-hidden className="shrink-0 text-warn" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs text-sub">
                      {s.project} / {s.service}
                    </p>
                    <p className="mt-px truncate text-xs text-subtle">
                      {activo
                        ? s.red === 'mixta'
                          ? 'Cambio en curso: tiene copias en la red compartida.'
                          : 'En la red compartida con los demás proyectos.'
                        : 'En la red de su proyecto.'}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={ocupado}
                    onClick={() => setConfirmacion({ tipo: 'aplicar', serviceIds: [s.serviceId], cuantos: 1, nombre: `${s.project} / ${s.service}` })}
                  >
                    {activo ? 'Aislar' : 'Cambiar'}
                  </Button>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="tnum text-xs text-subtle">
                {activo
                  ? cuenta(pendientes, 'servicio sigue en la red compartida', 'servicios siguen en la red compartida')
                  : cuenta(pendientes, 'servicio sigue en la red de su proyecto', 'servicios siguen en la red de su proyecto')}
              </span>
              <Button size="sm" disabled={ocupado} loading={aplicar.isPending} onClick={() => setConfirmacion({ tipo: 'aplicar', cuantos: pendientes })}>
                <Network size={13} /> {activo ? 'Aislar ahora' : 'Volver a la red compartida'}
              </Button>
            </div>
          </>
        )
      )}
      {detenidos > 0 && (
        <p className="text-xs text-subtle">
          {cuenta(detenidos, 'servicio detenido cambiará', 'servicios detenidos cambiarán')} de red cuando se{' '}
          {detenidos === 1 ? 'vuelva' : 'vuelvan'} a desplegar: {parados.map((s) => `${s.project} / ${s.service}`).join(', ')}.
        </p>
      )}

      <div className="mt-1 border-t border-line/60 pt-3">
        <p className="text-sm font-medium">Proyectos de plataforma</p>
        <p className="mt-1 text-xs text-subtle">
          Permanecen en la red de plataforma, con el panel, Traefik y Mailway. El proyecto del panel de Mailway se reconoce
          automáticamente.
        </p>
        {plataforma.length > 0 && (
          <div className="mt-2 overflow-hidden rounded-lg border border-line">
            {plataforma.map((p) => (
              <div key={p.projectId} className="flex items-center gap-3 border-b border-line/60 bg-bg px-3.5 py-2 text-xs last:border-b-0">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs text-sub">{p.project}</p>
                  <p className="mt-px truncate text-xs text-subtle">{MOTIVO[p.motivo]}</p>
                </div>
                {p.motivo === 'elegido' && (
                  <button
                    disabled={ocupado}
                    onClick={() => cambiar.mutate({ plataforma: elegidos.filter((id) => id !== p.projectId) })}
                    className="rounded-md p-1 text-subtle transition-colors hover:bg-surface2 hover:text-txt disabled:opacity-45 max-sm:p-2.5"
                    title="Retirar de la red de plataforma"
                    aria-label={`Retirar ${p.project} de la red de plataforma`}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {candidatos.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select
              className="input min-w-0 flex-1 text-xs"
              value={elegido}
              onChange={(e) => setElegido(e.target.value)}
              aria-label="Proyecto que se mantiene en la red de plataforma"
            >
              <option value="">Selecciona un proyecto…</option>
              {candidatos.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.client ? ` · ${p.client}` : ''}
                </option>
              ))}
            </select>
            <Button
              variant="secondary"
              size="sm"
              disabled={!elegido || ocupado}
              onClick={() => {
                const p = candidatos.find((x) => x.id === elegido);
                if (p) setConfirmacion({ tipo: 'plataforma', projectId: p.id, nombre: p.name });
              }}
            >
              Mantener en la red de plataforma
            </Button>
          </div>
        )}
      </div>

      <ConfirmModal
        open={!!dialogo}
        onClose={() => setConfirmacion(null)}
        onConfirm={() => {
          confirmar();
          if (confirmacion?.tipo === 'plataforma') setElegido('');
        }}
        loading={cambiar.isPending || aplicar.isPending}
        title={dialogo?.title ?? ''}
        message={dialogo?.message ?? ''}
        confirmLabel={dialogo?.label}
        confirmVariant={dialogo?.variant}
      />
    </div>
  );
}
