import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { mensajeErrorCorreo, OpcionesCorreo } from '../../cuenta';
import { Button, ErrorState, Field, Modal, Skeleton, useToast } from '../ui';

/**
 * «Activar el correo» (solo administración): crea o reutiliza el cliente de
 * Mailway de la cuenta con el plan elegido. Sin plan, Mailway aplica el
 * predeterminado de Ajustes → Correo (Mailway).
 */
export function ActivarCorreoModal({ workspaceId, open, onClose, onDone }: { workspaceId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [planId, setPlanId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const opciones = useQuery({
    queryKey: ['launch-options'],
    queryFn: () => api.get<OpcionesCorreo>('/launch/options'),
    enabled: open,
    staleTime: 60_000,
  });
  const activar = useMutation({
    mutationFn: () => api.post<{ ok: boolean; created: boolean }>(`/workspaces/${workspaceId}/mail/enable`, planId ? { planId } : {}),
    onSuccess: (r) => {
      toast(r.created ? 'Correo activado' : 'Correo vinculado a su cliente de Mailway', 'ok');
      setError(null);
      onDone();
    },
    onError: (err) => setError(mensajeErrorCorreo(err)),
  });
  const planes = opciones.data?.mail.plans ?? [];

  return (
    <Modal open={open} onClose={onClose} title="Activar el correo">
      <div className="flex flex-col gap-4">
        <p className="text-sm text-sub">
          Se crea el cliente de la cuenta en Mailway. Después podrás crear buzones y alias en los dominios que se añadan al cliente.
        </p>
        {opciones.isLoading ? (
          <Skeleton className="h-16" />
        ) : opciones.isError ? (
          <ErrorState compact title="No se han podido cargar los planes de correo" error={opciones.error} onRetry={() => opciones.refetch()} retrying={opciones.isFetching} />
        ) : !opciones.data?.mail.configured ? (
          <p className="rounded-lg border border-warn/25 bg-warn/[.08] px-3 py-2 text-xs leading-5 text-warn">
            Mailway no está configurado. Conéctalo en{' '}
            <Link to="/settings#mailway" className="font-medium underline">
              Ajustes → Correo (Mailway)
            </Link>
            .
          </p>
        ) : (
          <Field
            label="Plan de correo"
            hint={opciones.data.mail.error ? `No se han podido consultar los planes: ${opciones.data.mail.error}` : 'Define cuántos buzones, alias y dominios admite la cuenta.'}
          >
            <select className="input" value={planId} onChange={(e) => setPlanId(e.target.value)}>
              <option value="">El predeterminado de Ajustes</option>
              {planes.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.maxMailboxes > 0 ? `${p.maxMailboxes} buzones` : 'buzones sin límite'} · {p.maxDomains > 0 ? `${p.maxDomains} dominios` : 'dominios sin límite'}
                </option>
              ))}
            </select>
          </Field>
        )}
        {error && (
          <p role="alert" className="rounded-lg border border-err/30 bg-err/[.08] px-3 py-2 text-xs text-err">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => activar.mutate()} loading={activar.isPending} disabled={!opciones.data?.mail.configured}>
            Activar el correo
          </Button>
        </div>
      </div>
    </Modal>
  );
}
