import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { fmtDate } from '../../utils';
import { Button, ConfirmModal, useToast } from '../ui';

interface Recuperacion {
  id: string;
  correoAnterior: string;
  correoNuevo: string;
  movil: string;
  solicitada: number;
  desde: number;
  aprobada: boolean;
}

/** El cliente ha perdido su correo y solicita acceder con otro. Solo sale si hay algo que decidir. */
export function RecuperacionAcceso({ workspaceId }: { workspaceId: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [decision, setDecision] = useState<'aprobar' | 'rechazar' | null>(null);
  const clave = ['workspace-recuperacion', workspaceId];
  const ruta = `/workspaces/${encodeURIComponent(workspaceId)}/recuperacion-acceso`;
  const { data } = useQuery({ queryKey: clave, queryFn: () => api.get<{ recuperacion: Recuperacion | null }>(ruta) });
  const r = data?.recuperacion;
  const decidir = useMutation({
    mutationFn: (que: 'aprobar' | 'rechazar') => api.post<{ hecha: boolean }>(`${ruta}/${encodeURIComponent(r!.id)}/${que}`),
    onSuccess: ({ hecha }, que) => {
      setDecision(null);
      toast(que === 'rechazar' ? 'Solicitud rechazada. Se ha avisado al cliente.' : hecha ? 'Correo de acceso cambiado. Se ha avisado al cliente.' : 'Aprobado. El cambio se hará al terminar la espera.', 'ok');
      void qc.invalidateQueries({ queryKey: clave });
      void qc.invalidateQueries({ queryKey: ['workspace', workspaceId] });
    },
    onError: (err: Error) => {
      setDecision(null);
      toast(err.message, 'err');
      void qc.invalidateQueries({ queryKey: clave });
    },
  });
  if (!r) return null;
  const datos: [string, string][] = [
    ['Correo actual', r.correoAnterior],
    ['Correo nuevo', r.correoNuevo],
    ['Móvil confirmado', r.movil],
    ['Solicitado', fmtDate(r.solicitada)],
    ['El cambio se hará', `desde el ${fmtDate(r.desde)}`],
  ];
  return (
    <section className="card p-5">
      <h2 className="mb-1 text-base font-semibold">{r.aprobada ? 'Cambio de correo de acceso aprobado' : 'Cambio de correo de acceso por revisar'}</h2>
      <p className="mb-3 text-sm text-sub">No puede entrar en su correo. Ha confirmado su móvil, su NIF/CIF y el correo nuevo.</p>
      <dl className="mb-4 flex flex-col gap-1.5 text-sm">
        {datos.map(([etiqueta, valor]) => (
          <div key={etiqueta} className="flex min-w-0 flex-wrap justify-between gap-x-3">
            <dt className="text-sub">{etiqueta}</dt>
            <dd className="tnum min-w-0 break-all">{valor}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="secondary" onClick={() => setDecision('rechazar')}>
          {r.aprobada ? 'Cancelar el cambio' : 'Rechazar'}
        </Button>
        {!r.aprobada && (
          <Button size="sm" onClick={() => setDecision('aprobar')}>
            Aprobar
          </Button>
        )}
      </div>
      <ConfirmModal
        open={decision !== null}
        title={decision === 'aprobar' ? 'Aprobar el cambio de correo' : 'No cambiar el correo'}
        message={
          decision === 'aprobar'
            ? `El cliente accederá con ${r.correoNuevo}. Se cerrarán sus sesiones y se anularán su contraseña, sus llaves de acceso y sus tokens. Si tienes dudas, llámalo antes.`
            : 'El correo de acceso seguirá como está y se avisará al cliente.'
        }
        confirmLabel={decision === 'aprobar' ? 'Aprobar' : 'No cambiarlo'}
        onConfirm={() => decision && decidir.mutate(decision)}
        onClose={() => setDecision(null)}
        loading={decidir.isPending}
      />
    </section>
  );
}
