import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { timeAgo } from '../../utils';
import { Button, StatusBadge, useToast } from '../ui';

interface Acceso {
  serviceId: string;
  tipo: 'cliente' | 'equipo';
  usuario: string;
  web: string;
  proyecto: string;
  usado: number | null;
  caduca: number | null;
}

/** Quién puede entrar ahora mismo en los archivos de cada web por programa (SFTP o WebDAV). */
export default function AccesosAbiertos() {
  const toast = useToast();
  const cliente = useQueryClient();
  // Solo lo ve la administración: a cualquier otra sesión la ruta le contesta 403 y no se pinta nada.
  const q = useQuery({ queryKey: ['sitios-accesos'], queryFn: () => api.get<{ accesos: Acceso[] }>('/sitios/accesos'), retry: false });
  const revocar = useMutation({
    mutationFn: (a: Acceso) => api.del(`/sitios/accesos/${a.serviceId}?tipo=${a.tipo}`),
    onSuccess: () => {
      toast('Acceso eliminado.', 'ok');
      cliente.invalidateQueries({ queryKey: ['sitios-accesos'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  if (!q.data) return null;
  return (
    <section className="mt-8">
      <h2 className="text-sm font-semibold">Accesos a archivos (SFTP)</h2>
      {q.data.accesos.length === 0 ? (
        <p className="card mt-3 px-4 py-6 text-center text-xs text-subtle">No hay ningún acceso abierto.</p>
      ) : (
        <ul className="card mt-3 divide-y divide-line/60">
          {q.data.accesos.map((a) => (
            <li key={`${a.serviceId}-${a.tipo}`} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold">{a.proyecto || a.web}</p>
                <p className="truncate font-mono text-xs text-subtle">{a.usuario}</p>
              </div>
              <StatusBadge size="sm" tone={a.tipo === 'equipo' ? 'warn' : 'neutral'} label={a.tipo === 'equipo' ? 'Equipo' : 'Cliente'} />
              <span className="text-xs text-subtle">{a.usado ? `Usado ${timeAgo(a.usado)}` : 'Sin uso'}</span>
              <Button size="sm" variant="ghost" loading={revocar.isPending && revocar.variables === a} onClick={() => revocar.mutate(a)}>
                Eliminar
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
