import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Cpu, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { DockerUsage, SystemInfo } from '../../types';
import { fmtBytes, fmtNum } from '../../utils';
import { Button, ErrorState, Field, Skeleton, useToast } from '../ui';
import { useSinGuardar } from './PaginaPestanas';
import { ErrPill, OkPill, SettingsSection } from './Seccion';

function StatTile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-lg border border-line bg-bg px-3.5 py-3">
      <p className="text-xs text-subtle">{label}</p>
      <p className="tnum mt-0.5 text-sm font-semibold">{value}</p>
      <p className="mt-px text-xs text-sub">{sub}</p>
    </div>
  );
}

/** Estado del servidor, versiones que se conservan de cada servicio y espacio que se puede liberar. */
export default function Sistema() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const system = useQuery({
    queryKey: ['system'],
    queryFn: () => api.get<SystemInfo>('/system'),
  });
  const dockerUsage = useQuery({
    queryKey: ['dockerUsage'],
    queryFn: () => api.get<DockerUsage>('/system/docker-usage'),
    // Sin esperar a `system`: solo se deja de pedir si dice que no hay Docker.
    enabled: system.data?.docker !== false,
    staleTime: 60_000,
    retry: false,
  });

  const prune = useMutation({
    mutationFn: () => api.post<{ reclaimed: string }>('/system/prune'),
    onSuccess: (res) => {
      toast(`Espacio liberado: ${res.reclaimed}`, 'ok');
      queryClient.invalidateQueries({ queryKey: ['dockerUsage'] });
      queryClient.invalidateQueries({ queryKey: ['system'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Versiones por servicio cuya imagen se conserva: se guarda aparte, con su botón.
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.get<{ settings: { keepImages: string | null }; defaults?: { keepImages: number } }>('/settings'),
  });
  const guardadas = settings.data?.settings.keepImages ?? '';
  const [keepImages, setKeepImages] = useState(guardadas);
  useEffect(() => setKeepImages(guardadas), [guardadas]);
  const cambia = keepImages.trim() !== guardadas;
  useSinGuardar(cambia);
  const saveKeepImages = useMutation({
    mutationFn: () => api.put('/settings', { keepImages: keepImages.trim() }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['settings'] });
      toast('Ajuste guardado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (system.isLoading) return <Skeleton className="h-40 w-full rounded-xl" />;

  const sys = system.data;
  if (!sys)
    return (
      <SettingsSection id="sistema" icon={<Cpu size={15} />} iconClass="text-acc-soft" title="Sistema" description="Estado del servidor y uso del disco">
        <ErrorState
          compact
          title="No se ha podido leer el estado del sistema"
          error={system.error}
          onRetry={() => system.refetch()}
          retrying={system.isFetching}
        />
      </SettingsSection>
    );

  return (
    <SettingsSection
      id="sistema"
      icon={<Cpu size={15} />}
      iconClass="text-acc-soft"
      title="Sistema"
      description="Estado del servidor y uso del disco"
      aside={
        <div className="flex flex-col gap-1.5 sm:items-end">
          <div className="flex flex-wrap gap-2">
            {sys.docker ? <OkPill dot label="Docker conectado" /> : <ErrPill label="Docker no disponible" />}
            {sys.nixpacks ? <OkPill dot label="Nixpacks instalado" /> : <ErrPill label="Nixpacks no instalado" />}
          </div>
          {/* La orden va pegada al aviso: sin Nixpacks, los repos sin Dockerfile no se construyen. */}
          {/* Nixpacks va dentro de la imagen de Skyway: instalarlo en el host no
              sirve, y su script oficial no funciona en Alpine. */}
          {!sys.nixpacks && (
            <p className="max-w-xs text-xs text-subtle sm:text-right">
              Reconstruye la imagen con <span className="font-mono">skyway update</span> (o, si persiste,{' '}
              <span className="font-mono">docker compose build --no-cache skyway</span>).
            </p>
          )}
        </div>
      }
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-2.5">
        <StatTile label="CPU" value={`${sys.host.cpus} núcleos`} sub={`carga ${fmtNum(sys.host.load[0])}`} />
        <StatTile label="Memoria" value={`${fmtBytes(sys.host.freeMem)} libres`} sub={`de ${fmtBytes(sys.host.totalMem)}`} />
        <StatTile
          label="Disco"
          value={sys.disk ? `${fmtBytes(sys.disk.free)} libres` : 'n/d'}
          sub={sys.disk ? `de ${fmtBytes(sys.disk.total)}` : ''}
        />
        <StatTile label="Skyway" value={`v${sys.version}`} sub={`${sys.host.platform}/${sys.host.arch}`} />
      </div>

      {/* Cuántas versiones se pueden recuperar sin compilar (botón «Volver a esta versión»). */}
      <div className="mt-3 rounded-lg border border-line bg-bg px-3.5 py-3">
        <Field
          label="Versiones conservadas por servicio"
          hint={`Para volver a una versión anterior sin compilar. De 1 a 50; por defecto, ${settings.data?.defaults?.keepImages ?? 5}. Cada una ocupa disco.`}
        >
          <div className="flex items-center gap-2">
            <input
              className="input tnum w-28"
              type="number"
              inputMode="numeric"
              min={1}
              max={50}
              placeholder={String(settings.data?.defaults?.keepImages ?? 5)}
              value={keepImages}
              onChange={(e) => setKeepImages(e.target.value)}
            />
            <Button
              variant="secondary"
              onClick={() => saveKeepImages.mutate()}
              loading={saveKeepImages.isPending}
              disabled={!cambia}
            >
              Guardar
            </Button>
          </div>
        </Field>
      </div>

      {dockerUsage.data && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-bg px-3.5 py-3">
          <div className="tnum flex flex-wrap gap-4 text-xs text-sub">
            <span>
              Imágenes <span className="font-semibold text-txt">{fmtBytes(dockerUsage.data.images.size)}</span> ({dockerUsage.data.images.count})
            </span>
            <span>
              Volúmenes <span className="font-semibold text-txt">{fmtBytes(dockerUsage.data.volumes.size)}</span> ({dockerUsage.data.volumes.count})
            </span>
            <span>
              Caché de build <span className="font-semibold text-txt">{fmtBytes(dockerUsage.data.buildCache.size)}</span>
            </span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => prune.mutate()}
            loading={prune.isPending}
            title="Elimina imágenes sin referencia y la caché de compilación. No afecta a los volúmenes: los que dejaron proyectos eliminados se eliminan en «Datos sin proyecto»."
          >
            <Trash2 size={13} /> Liberar espacio
          </Button>
        </div>
      )}
    </SettingsSection>
  );
}
