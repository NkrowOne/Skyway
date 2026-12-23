import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, DatabaseBackup, Download, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { fmtBytes, fmtDateTime } from '../../utils';
import { Button, ConfirmModal, ErrorState, Skeleton, useToast } from '../ui';
import { SettingsSection } from './Seccion';

interface SystemBackup {
  file: string;
  size: number;
  createdAt: number;
}

/** Copias de la base del panel (`skyway.db`), en el propio servidor. Las que salen de él son las «Copias externas». */
export default function CopiasPanel() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const sysBackups = useQuery({
    queryKey: ['systemBackups'],
    queryFn: () => api.get<{ backups: SystemBackup[]; retention: number }>('/system/backups'),
  });

  const createSysBackup = useMutation({
    mutationFn: () => api.post<{ backup: SystemBackup }>('/system/backups'),
    onSuccess: (res) => {
      toast(`Copia creada: ${res.backup.file}`, 'ok');
      queryClient.invalidateQueries({ queryKey: ['systemBackups'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Copia pendiente de confirmar el borrado: es irreversible y el icono va pegado al de descargar.
  const [backupToDelete, setBackupToDelete] = useState<SystemBackup | null>(null);
  const deleteSysBackup = useMutation({
    mutationFn: (file: string) => api.del(`/system/backups/${encodeURIComponent(file)}`),
    onSuccess: () => {
      setBackupToDelete(null);
      toast('Copia eliminada', 'ok');
      queryClient.invalidateQueries({ queryKey: ['systemBackups'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <>
      <SettingsSection
        id="copias-panel"
        icon={<DatabaseBackup size={15} />}
        iconClass="text-ok"
        title="Copias de seguridad del panel"
        description={
          <>
            Copia diaria de usuarios, proyectos, servicios y variables. Se conservan las {sysBackups.data?.retention ?? 7}{' '}
            últimas y la última de cada uno de los 7 días anteriores.
          </>
        }
        aside={
          <Button size="sm" variant="secondary" onClick={() => createSysBackup.mutate()} loading={createSysBackup.isPending}>
            <DatabaseBackup size={13} /> Crear ahora
          </Button>
        }
      >
        {sysBackups.isLoading ? (
          <Skeleton className="h-24 w-full rounded-lg" />
        ) : sysBackups.isError ? (
          <ErrorState
            compact
            className="rounded-lg border border-dashed border-line"
            title="No se han podido listar las copias"
            error={sysBackups.error}
            onRetry={() => sysBackups.refetch()}
            retrying={sysBackups.isFetching}
          />
        ) : (sysBackups.data?.backups.length ?? 0) === 0 ? (
          <p className="rounded-lg border border-dashed border-line px-3.5 py-4 text-center text-xs text-subtle">
            Todavía no hay copias. La primera se creará esta madrugada; también puedes pulsar «Crear ahora».
          </p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-line">
            {sysBackups.data!.backups.map((b) => (
              <div
                key={b.file}
                className="flex items-center gap-3 border-b border-line/60 bg-bg px-3.5 py-2 text-xs last:border-b-0"
              >
                {/* En el móvil el nombre lleva su propia línea: junto a la fecha y al tamaño solo se leía su primera letra. */}
                <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3">
                  <span className="min-w-0 truncate font-mono text-sub sm:flex-1">{b.file}</span>
                  <span className="tnum flex shrink-0 gap-3 text-subtle">
                    <span>{fmtDateTime(b.createdAt)}</span>
                    <span className="sm:w-16 sm:text-right">{fmtBytes(b.size)}</span>
                  </span>
                </div>
                <a
                  href={`/api/system/backups/${encodeURIComponent(b.file)}/download`}
                  className="rounded-md p-1 text-subtle transition-colors hover:bg-surface2 hover:text-txt max-sm:p-2.5"
                  title="Descargar copia"
                  aria-label="Descargar copia"
                >
                  <Download size={13} />
                </a>
                {/* Un filo entre descargar y eliminar: pegados, el pulgar acertaba en el equivocado. */}
                <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-line" />
                <button
                  onClick={() => setBackupToDelete(b)}
                  className="rounded-md p-1 text-subtle transition-colors hover:bg-err/10 hover:text-err max-sm:p-2.5"
                  title="Eliminar copia"
                  aria-label="Eliminar copia"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <p className="mt-3 text-xs text-subtle">Se recomienda conservar alguna copia fuera del servidor.</p>
        <details className="group animate-details mt-2">
          <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-sub hover:text-txt">
            <ChevronDown size={12} className="shrink-0 transition-transform duration-200 ease-out group-open:rotate-180" />
            Restauración de una copia
          </summary>
          <p className="details-body mt-1.5 text-xs leading-relaxed text-subtle">
            Para restaurar el panel, sustituye <span className="font-mono">/data/skyway.db</span> por la copia y reinicia el servicio.
          </p>
        </details>
      </SettingsSection>
      <ConfirmModal
        open={!!backupToDelete}
        onClose={() => setBackupToDelete(null)}
        onConfirm={() => backupToDelete && deleteSysBackup.mutate(backupToDelete.file)}
        title="Eliminar copia"
        message={`Se eliminará «${backupToDelete?.file ?? ''}». Si no la has descargado, no quedará ninguna copia.`}
        loading={deleteSysBackup.isPending}
      />
    </>
  );
}
