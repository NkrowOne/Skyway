import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { api } from '../../api';
import { GithubConnector } from '../../types';
import { timeAgo } from '../../utils';
import { ConfirmModal, ErrorState, Skeleton, useToast } from '../ui';

/** Cuentas de GitHub que los clientes han conectado a sus proyectos: el control central para revocarlas. */
export default function CuentasGithub() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const connectors = useQuery({
    queryKey: ['connectors', 'all'],
    queryFn: () => api.get<{ connectors: GithubConnector[] }>('/connectors'),
  });
  const [connectorToRevoke, setConnectorToRevoke] = useState<GithubConnector | null>(null);
  const revokeConnector = useMutation({
    mutationFn: (id: string) => api.del(`/connectors/${id}`),
    onSuccess: () => {
      setConnectorToRevoke(null);
      toast('Conector revocado', 'ok');
      queryClient.invalidateQueries({ queryKey: ['connectors'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <>
      {connectors.isLoading ? (
        <Skeleton className="h-12 w-full rounded-lg" />
      ) : connectors.isError ? (
        <ErrorState
          compact
          className="rounded-lg border border-dashed border-line"
          title="No se han podido cargar los conectores"
          error={connectors.error}
          onRetry={() => connectors.refetch()}
          retrying={connectors.isFetching}
        />
      ) : (connectors.data?.connectors.length ?? 0) === 0 ? (
        <p className="rounded-lg border border-dashed border-line px-3.5 py-3.5 text-center text-xs text-subtle">
          Todavía ningún cliente ha conectado una cuenta.
        </p>
      ) : (
        <div className="overflow-hidden rounded-lg border border-line">
          {connectors.data!.connectors.map((c) => (
            <div key={c.id} className="flex items-center gap-3 border-b border-line/60 bg-bg px-3.5 py-2 text-xs last:border-b-0">
              <div className="min-w-0 flex-1">
                <p className="truncate">
                  <span className="font-medium">{c.project_name}</span>
                  {c.project_client ? <span className="text-subtle"> · {c.project_client}</span> : ''}
                  <span className="text-sub">, {c.name} </span>
                  <span className="font-mono text-xs text-sub">@{c.gh_login}</span>
                </p>
                <p className="mt-px truncate text-xs text-subtle">
                  conectado por {c.created_by} · {timeAgo(c.created_at)}
                  {c.last_used_at ? ` · último despliegue ${timeAgo(c.last_used_at)}` : ' · sin uso'}
                </p>
              </div>
              <button
                onClick={() => setConnectorToRevoke(c)}
                className="rounded-md p-1 text-subtle transition-colors hover:bg-err/10 hover:text-err max-sm:p-2.5"
                title="Revocar conector"
                aria-label="Revocar conector"
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
      <ConfirmModal
        open={!!connectorToRevoke}
        onClose={() => setConnectorToRevoke(null)}
        onConfirm={() => connectorToRevoke && revokeConnector.mutate(connectorToRevoke.id)}
        title="Revocar conector"
        message={`«${connectorToRevoke?.name}» (@${connectorToRevoke?.gh_login}) de «${connectorToRevoke?.project_name}» dejará de utilizarse: sus servicios pasarán a usar el token global en el próximo despliegue.`}
        confirmLabel="Revocar"
        loading={revokeConnector.isPending}
      />
    </>
  );
}
