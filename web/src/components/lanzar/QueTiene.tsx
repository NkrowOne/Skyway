import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Bot, Clock, CreditCard, FileText, Mail } from 'lucide-react';
import { api } from '../../api';
import { ErrorState, Skeleton, StatusBadge } from '../ui';
import { MiniMeter } from '../QuotaMeter';
import { QUOTE_STATUS_LABEL, QuoteStatus, dinero, numero } from '../../negocio';
import { WorkspaceServices, fmtCapacidad } from '../../lanzamiento';
import { cx } from '../../utils';

/*
 * «Qué tiene» una cuenta: plan y cuota frente a uso, cuotas activas, correo,
 * IA y presupuestos abiertos (`GET /api/workspaces/:id/services`).
 *
 * Autónomo a propósito: recibe solo el id de la cuenta y hace su propia
 * consulta, porque lo usan «Lanzar cliente» y la ficha de la cuenta. La clave
 * de la consulta es la misma en los dos sitios para que compartan caché.
 */

export function serviciosQueryKey(workspaceId: string) {
  return ['workspace-services', workspaceId] as const;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function Bloque({ icon, titulo, children, className }: { icon: React.ReactNode; titulo: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cx('min-w-0', className)}>
      <p className="mb-2 flex items-center gap-1.5 eyebrow text-subtle">
        <span className="[&>svg]:block" aria-hidden>
          {icon}
        </span>
        {titulo}
      </p>
      {children}
    </div>
  );
}

function intervaloTexto(i: string): string {
  return i === 'yearly' ? '/año' : i === 'monthly' ? '/mes' : '';
}

export function QueTiene({ workspaceId, className }: { workspaceId: string; className?: string }) {
  const q = useQuery({
    queryKey: serviciosQueryKey(workspaceId),
    queryFn: () => api.get<WorkspaceServices>(`/workspaces/${workspaceId}/services`),
    staleTime: 15_000,
  });

  if (q.isLoading) {
    return (
      <div className={cx('grid gap-4 p-4 sm:grid-cols-2', className)} aria-busy>
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  if (q.isError || !q.data) {
    return <ErrorState compact className={className} title="No se ha podido consultar qué tiene la cuenta" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />;
  }

  const s = q.data;
  const activas = s.subscriptions.filter((x) => x.status === 'active');
  const otras = s.subscriptions.filter((x) => x.status !== 'active');

  return (
    <div className={cx('flex flex-col gap-5 p-4', className)}>
      {s.pendingJobs > 0 && (
        <p role="status" className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs leading-5 text-txt">
          <Clock size={13} className="mt-0.5 shrink-0 text-warn" aria-hidden />
          {s.pendingJobs === 1 ? 'Hay 1 servicio pendiente de activarse.' : `Hay ${s.pendingJobs} servicios pendientes de activarse.`} Su estado está en la ficha del presupuesto que los
          contrata.
        </p>
      )}

      <Bloque icon={<CreditCard size={12} />} titulo="Plan y cuota">
        <p className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="font-semibold text-txt">{s.account.planName ?? 'Sin plan asignado'}</span>
          {s.account.status === 'suspended' && <StatusBadge tone="warn" label="Cuenta suspendida" />}
        </p>
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
          <MiniMeter label="Proyectos" used={s.usage.projects} ceiling={s.quota.maxProjects} />
          <MiniMeter label="Servicios" used={s.usage.services} ceiling={s.quota.maxServices} />
          <MiniMeter label="Usuarios" used={s.usage.members} ceiling={s.quota.maxMembers} />
          <MiniMeter label="CPU" used={s.usage.cpuCores} ceiling={s.quota.cpuCores} format={(n) => numero(round2(n))} />
          <MiniMeter label="Memoria" used={s.usage.memoryMb} ceiling={s.quota.memoryMb} format={fmtCapacidad} />
          <MiniMeter label="Disco" used={s.usage.diskMb} ceiling={s.quota.diskMb} format={fmtCapacidad} />
        </div>
      </Bloque>

      <Bloque icon={<FileText size={12} />} titulo="Cuotas">
        {s.subscriptions.length === 0 ? (
          <p className="text-xs text-subtle">No tiene cuotas contratadas.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {[...activas, ...otras].map((x) => (
              <li key={x.id} className="flex items-baseline justify-between gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 truncate">
                  {x.qty !== 1 && <span className="tnum text-subtle">{numero(x.qty)} × </span>}
                  {x.name}
                  {x.status !== 'active' && <span className="text-xs text-subtle"> · {x.status === 'paused' ? 'en pausa' : x.status}</span>}
                </span>
                <span className="shrink-0 tnum text-sub">
                  {dinero(Math.round(x.qty * x.unitCents), s.currency)}
                  <span className="text-xs text-subtle">{intervaloTexto(x.interval)}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 flex items-baseline justify-between gap-3 text-sm">
          <span className="text-sub">Ingreso mensual</span>
          <span className="tnum font-semibold">{dinero(s.mrrCents, s.currency)}</span>
        </p>
      </Bloque>

      <div className="grid gap-5 sm:grid-cols-2">
        <Bloque icon={<Mail size={12} />} titulo="Correo">
          {!s.mail.configured ? (
            <p className="text-xs leading-5 text-subtle">Mailway no está conectado a Skyway.</p>
          ) : s.mail.error ? (
            <p className="text-xs leading-5 text-warn">No se ha podido consultar: {s.mail.error}</p>
          ) : !s.mail.clientId ? (
            <p className="text-xs leading-5 text-subtle">Sin correo activo.</p>
          ) : (
            <dl className="flex flex-col gap-1 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-sub">Plan</dt>
                <dd className="truncate">{s.mail.plan ?? '—'}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-sub">Buzones</dt>
                <dd className="tnum">
                  {s.mail.mailboxes}
                  {s.mail.maxMailboxes > 0 && <span className="text-subtle"> / {s.mail.maxMailboxes}</span>}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-sub">Dominios</dt>
                <dd className="tnum">{s.mail.domains}</dd>
              </div>
            </dl>
          )}
        </Bloque>

        <Bloque icon={<Bot size={12} />} titulo="Inteligencia artificial">
          {!s.ai.enabled ? (
            <p className="text-xs leading-5 text-subtle">Sin IA activa.</p>
          ) : (
            <dl className="flex flex-col gap-1 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-sub">Tope al mes</dt>
                <dd className="tnum">{s.ai.budgetCentsMonth != null ? dinero(s.ai.budgetCentsMonth, s.currency) : 'Sin tope'}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-sub">Gastado este ciclo</dt>
                <dd className="tnum">{dinero(s.ai.spendCentsCycle, s.currency)}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-sub">Claves</dt>
                <dd className="tnum">
                  {s.ai.liveKeys}
                  <span className="text-subtle"> / {s.ai.maxKeys}</span>
                </dd>
              </div>
            </dl>
          )}
        </Bloque>
      </div>

      {s.openQuotes.length > 0 && (
        <Bloque icon={<FileText size={12} />} titulo="Presupuestos abiertos">
          <ul className="flex flex-col gap-1">
            {s.openQuotes.map((o) => (
              <li key={o.id} className="flex min-w-0 items-baseline gap-2 text-sm">
                <Link to={`/quotes/${o.id}`} className="shrink-0 font-mono text-xs text-acc-soft hover:underline">
                  {o.number}
                </Link>
                <span className="min-w-0 truncate text-sub">{o.title}</span>
                <span className="ml-auto shrink-0 text-xs text-subtle">{QUOTE_STATUS_LABEL[o.status as QuoteStatus] ?? o.status}</span>
              </li>
            ))}
          </ul>
        </Bloque>
      )}
    </div>
  );
}
