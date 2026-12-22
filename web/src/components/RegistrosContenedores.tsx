import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { fmtBytes } from '../utils';
import { Button, ConfirmModal, ErrorState, Skeleton, Toggle, useToast } from './ui';

interface Estado {
  activo: boolean;
  dias: number;
  ultimo: number | null;
}

interface Cuenta {
  revisados: number;
  recortados: number;
  bytes: number;
  ilegibles: number;
  errores: number;
  excluidos: number;
}

/**
 * Ajustes → Registros de los contenedores. Activarlo borra líneas sin vuelta
 * atrás: por eso empieza apagado, enseña antes cuánto se quitaría y pide
 * confirmación.
 */
export default function RegistrosContenedores() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [confirmar, setConfirmar] = useState(false);
  const estado = useQuery({ queryKey: ['registros'], queryFn: () => api.get<Estado>('/system/registros') });

  const contar = useMutation({
    mutationFn: () => api.post<{ cuenta: Cuenta }>('/system/registros/contar'),
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const guardar = useMutation({
    mutationFn: (activo: boolean) => api.put<Estado>('/system/registros', { activo }),
    onSuccess: (r) => {
      queryClient.setQueryData(['registros'], r);
      setConfirmar(false);
      toast(r.activo ? 'Recorte activado: se aplica en unos minutos y después cada día' : 'Recorte desactivado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (estado.isLoading) return <Skeleton className="h-16" />;
  if (estado.isError || !estado.data) return <ErrorState compact error={estado.error} onRetry={() => void estado.refetch()} />;
  const { activo, dias, ultimo } = estado.data;
  const cuenta = contar.data?.cuenta;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 text-xs text-sub">
          <p className="font-medium text-txt">Eliminar las líneas de más de {dias} días</p>
          <p className="mt-0.5">
            {activo ? (ultimo ? `Última revisión: ${new Date(ultimo).toLocaleString('es-ES')}` : 'Se aplica en unos minutos.') : 'Desactivado: los registros solo tienen límite de tamaño.'}
          </p>
        </div>
        <Toggle
          label={`Eliminar las líneas de más de ${dias} días`}
          checked={activo}
          disabled={guardar.isPending}
          onChange={(v) => (v ? setConfirmar(true) : guardar.mutate(false))}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" variant="secondary" onClick={() => contar.mutate()} loading={contar.isPending}>
          Calcular el espacio que se liberaría
        </Button>
        {cuenta && (
          <p className="tnum text-xs text-sub" role="status">
            {cuenta.recortados === 0 ? 'No hay líneas que eliminar' : `${fmtBytes(cuenta.bytes)} en ${cuenta.recortados} de ${cuenta.revisados} ficheros`}
            {cuenta.excluidos > 0 && ` · ${cuenta.excluidos} contenedores de Mailway sin tocar`}
            {cuenta.errores + cuenta.ilegibles > 0 && ` · ${cuenta.errores + cuenta.ilegibles} ficheros por revisar`}
          </p>
        )}
      </div>
      <ConfirmModal
        open={confirmar}
        onClose={() => setConfirmar(false)}
        onConfirm={() => guardar.mutate(true)}
        loading={guardar.isPending}
        title="Activar la eliminación de registros antiguos"
        message={`Cada día se eliminarán las líneas de más de ${dias} días de los registros de los contenedores, salvo los de Mailway. No se pueden recuperar.`}
        confirmLabel="Activar"
      />
    </div>
  );
}
