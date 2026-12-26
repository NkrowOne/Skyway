import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MonitorCheck } from 'lucide-react';
import { api } from '../api';
import { SeccionPerfil } from './SeccionPerfil';
import { Button, useToast } from './ui';

const CLAVE = ['equipos-recordados'];

/** Equipos en los que no se vuelve a solicitar el código al entrar. Solo sale si hay alguno. */
export function EquiposRecordados() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<{ total: number }>('/auth/equipos') });
  const olvidar = useMutation({
    mutationFn: () => api.del('/auth/equipos'),
    onSuccess: () => {
      queryClient.setQueryData(CLAVE, { total: 0 });
      toast('Se solicitará un código la próxima vez que accedas', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const total = q.data?.total ?? 0;
  if (!total) return null;
  return (
    <SeccionPerfil
      icon={<MonitorCheck size={15} />}
      iconClass="text-info"
      title="Equipos recordados"
      aside={
        <Button size="sm" variant="secondary" loading={olvidar.isPending} onClick={() => olvidar.mutate()}>
          Olvidar todos
        </Button>
      }
    >
      <p className="text-sm text-sub">{total === 1 ? 'Accedes sin código en 1 equipo.' : `Accedes sin código en ${total} equipos.`}</p>
    </SeccionPerfil>
  );
}
