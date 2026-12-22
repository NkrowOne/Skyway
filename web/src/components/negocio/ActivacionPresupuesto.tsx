import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, RotateCw, Zap } from 'lucide-react';
import { api } from '../../api';
import { useLatched } from '../../hooks';
import { Button, ConfirmModal, ErrorState, Skeleton, StatusBadge, useToast } from '../ui';
import { QuoteAdmin, fechaHora } from '../../negocio';
import { JOB_ESTADO_LABEL, JOB_ESTADO_TONE, LaunchOptions, ProvisionJob, serviciosQueryKey, traducirPlanCorreo } from '../../lanzamiento';

/*
 * «Qué se activará» de un presupuesto: antes de iniciarse, lo que harán las
 * líneas con `provision`; una vez iniciado, el estado de cada trabajo de
 * aprovisionamiento con «Reintentar» y «Cancelar».
 */

export function jobsQueryKey(quoteId: string) {
  return ['provision-jobs', quoteId] as const;
}

export function ActivacionPresupuesto({ quote }: { quote: QuoteAdmin }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const plan = quote.provisionPlan ?? [];
  const iniciado = !!quote.recurringActivatedAt;
  const [cancelar, setCancelar] = useState<ProvisionJob | null>(null);
  const cancelarVisible = useLatched(cancelar);

  // Solo para poner nombre al plan de correo (el servidor da su id).
  const opciones = useQuery({ queryKey: ['launch-options'], queryFn: () => api.get<LaunchOptions>('/launch/options'), staleTime: 60_000, enabled: plan.some((p) => p.kind === 'mail') });
  const mailPlans = opciones.data?.mail.plans;

  const jobs = useQuery({
    queryKey: jobsQueryKey(quote.id),
    queryFn: () => api.get<{ jobs: ProvisionJob[] }>(`/provision/jobs?quoteId=${encodeURIComponent(quote.id)}`),
    enabled: iniciado,
    // Mientras quede algo pendiente, se refresca solo: el correo se reintenta en segundo plano.
    refetchInterval: (q) => (q.state.data?.jobs.some((j) => j.status === 'pending') ? 15_000 : false),
  });

  const refrescar = () => {
    queryClient.invalidateQueries({ queryKey: jobsQueryKey(quote.id) });
    queryClient.invalidateQueries({ queryKey: ['quote', quote.id] });
    if (quote.workspaceId) queryClient.invalidateQueries({ queryKey: serviciosQueryKey(quote.workspaceId) });
  };
  const reintentar = useMutation({
    mutationFn: (id: string) => api.post<{ job: ProvisionJob }>(`/provision/jobs/${id}/retry`),
    onSuccess: (r) => {
      toast(r.job.status === 'done' ? `${r.job.label}: activado` : `${r.job.label}: sigue sin activarse`, r.job.status === 'done' ? 'ok' : 'err');
      refrescar();
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      refrescar();
    },
  });
  const cancelarJob = useMutation({
    mutationFn: (id: string) => api.post<{ job: ProvisionJob }>(`/provision/jobs/${id}/cancel`),
    onSuccess: (r) => {
      setCancelar(null);
      toast(`${r.job.label}: activación cancelada`, 'ok');
      refrescar();
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      refrescar();
    },
  });

  if (plan.length === 0 && !iniciado) return null;

  let intro: string;
  if (iniciado) intro = 'Estado de los servicios de este presupuesto.';
  else if (quote.status === 'accepted')
    intro =
      quote.recurringStart === 'on_payment' && !quote.paidAt
        ? 'Se activará automáticamente al registrar el cobro.'
        : 'Se activará cuando pulses «Iniciar servicios y cuotas».';
  else if (quote.recurringStart === 'on_accept') intro = 'Se activará automáticamente en cuanto se acepte.';
  else if (quote.recurringStart === 'on_payment')
    intro =
      quote.totals.dueOnAccept.totalCents > 0
        ? 'Se activará automáticamente cuando registres el cobro del pago al aceptar.'
        : 'Se activará automáticamente en cuanto se acepte: no hay pago al aceptar que esperar.';
  else intro = 'Se activará cuando, tras la aceptación, pulses «Iniciar servicios y cuotas».';

  const lista = jobs.data?.jobs ?? [];
  // Si ya se inició pero el presupuesto no activa nada, no hay sección que enseñar.
  if (iniciado && plan.length === 0 && jobs.isSuccess && lista.length === 0) return null;

  return (
    <section className="card">
      <div className="border-b border-line px-4 py-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <Zap size={15} className="text-acc-soft" aria-hidden /> Servicios por activar
        </h2>
        <p className="mt-0.5 text-xs text-subtle">{intro}</p>
      </div>

      {!iniciado ? (
        <ul className="divide-y divide-line">
          {plan.map((p) => (
            <li key={p.lineId} className="px-4 py-3">
              <p className="text-sm text-txt">{p.label}</p>
              {p.detail && <p className="mt-0.5 text-xs text-sub">{traducirPlanCorreo(p.detail, mailPlans)}</p>}
            </li>
          ))}
        </ul>
      ) : jobs.isLoading ? (
        <div className="flex flex-col gap-2 p-4" aria-busy>
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : jobs.isError ? (
        <ErrorState compact title="No se ha podido consultar el estado de la activación" error={jobs.error} onRetry={() => jobs.refetch()} retrying={jobs.isFetching} />
      ) : lista.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-subtle">No hay trabajos de activación para este presupuesto.</p>
      ) : (
        <ul className="divide-y divide-line">
          {lista.map((j) => {
            const abierto = j.status === 'pending' || j.status === 'failed';
            return (
              <li key={j.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm text-txt">
                    <span className="min-w-0 break-words">{j.label}</span>
                    <StatusBadge tone={JOB_ESTADO_TONE[j.status]} label={JOB_ESTADO_LABEL[j.status]} pulse={j.status === 'pending'} />
                  </p>
                  {j.detail && <p className="mt-0.5 text-xs text-sub">{traducirPlanCorreo(j.detail, mailPlans)}</p>}
                  {j.status === 'done' && j.doneAt && <p className="mt-0.5 text-xs text-subtle">Activado el {fechaHora(j.doneAt)}.</p>}
                  {abierto && (
                    <p className="mt-0.5 text-xs text-subtle">
                      {j.attempts === 0 ? 'Sin intentos todavía.' : j.attempts === 1 ? '1 intento.' : `${j.attempts} intentos.`}
                      {j.status === 'pending' && j.nextAttemptAt ? ` Próximo intento: ${fechaHora(j.nextAttemptAt)}.` : ''}
                    </p>
                  )}
                  {abierto && j.lastError && <p className="mt-1 break-words text-xs text-err">Último error: {j.lastError}</p>}
                </div>
                {abierto && (
                  <div className="flex shrink-0 gap-2">
                    <Button size="sm" variant="secondary" onClick={() => reintentar.mutate(j.id)} loading={reintentar.isPending && reintentar.variables === j.id} disabled={reintentar.isPending}>
                      <RotateCw size={13} /> Reintentar
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setCancelar(j)} disabled={cancelarJob.isPending}>
                      <Ban size={13} /> Cancelar
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmModal
        open={!!cancelar}
        onClose={() => setCancelar(null)}
        onConfirm={() => cancelar && cancelarJob.mutate(cancelar.id)}
        title="Cancelar la activación"
        message={`«${cancelarVisible?.label ?? ''}» no se activará y no se volverá a intentar. Las facturas emitidas no cambian: si es necesario un reembolso, gestiónalo desde la facturación de la cuenta.`}
        confirmLabel="Cancelar la activación"
        loading={cancelarJob.isPending}
      />
    </section>
  );
}
