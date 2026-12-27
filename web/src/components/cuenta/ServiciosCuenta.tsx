import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Boxes, Clock, FileText, Mail, Sparkles } from 'lucide-react';
import { api } from '../../api';
import { importeCuota, ServiciosDeCuenta, usoCorreo, usoDe } from '../../cuenta';
import { serviciosQueryKey } from '../../lanzamiento';
import { QuoteStatus, estadoPresupuesto } from '../../negocio';
import { cx, fmtMb, fmtMoney } from '../../utils';
import { ErrorState, Section, Skeleton, StatusBadge } from '../ui';

const SUB_ESTADO: Record<ServiciosDeCuenta['subscriptions'][number]['status'], { label: string; tone: 'ok' | 'warn' | 'neutral' }> = {
  active: { label: 'Activa', tone: 'ok' },
  paused: { label: 'En pausa', tone: 'neutral' },
  cancelled: { label: 'Cancelada', tone: 'neutral' },
};

function Bloque({ icon, titulo, children, accion }: { icon: ReactNode; titulo: string; children: ReactNode; accion?: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="mb-2 flex min-h-[1.5rem] items-center justify-between gap-2">
        <p className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-txt">
          <span className="shrink-0 text-subtle [&>svg]:block">{icon}</span>
          {titulo}
        </p>
        {accion}
      </div>
      {children}
    </div>
  );
}

function Linea({ label, valor, aviso }: { label: string; valor: ReactNode; aviso?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className="text-subtle">{label}</span>
      <span className={cx('tnum text-right font-medium', aviso ? 'text-warn' : 'text-txt')}>{valor}</span>
    </div>
  );
}

/**
 * «Servicios contratados»: plan y recursos, cuotas recurrentes, correo, IA y
 * presupuestos abiertos de una cuenta, con `GET /api/workspaces/:id/services`.
 * Autónoma: recibe solo el id. Comparte la clave de la consulta con «Qué
 * tiene» de «Lanzar cliente» (`serviciosQueryKey`), que enseña lo mismo a quien
 * prepara un presupuesto.
 *
 * - `sinRecursos`: oculta el bloque de recursos donde ya hay medidores de cuota.
 * - `onOpenTab`: dentro de la ficha, los bloques llevan a su pestaña.
 */
export function ServiciosCuenta({
  workspaceId,
  isAdmin = false,
  sinRecursos = false,
  onOpenTab,
}: {
  workspaceId: string;
  isAdmin?: boolean;
  sinRecursos?: boolean;
  onOpenTab?: (tab: string) => void;
}) {
  const q = useQuery({
    queryKey: serviciosQueryKey(workspaceId),
    queryFn: () => api.get<ServiciosDeCuenta>(`/workspaces/${workspaceId}/services`),
    staleTime: 30_000,
  });
  const d = q.data;
  const money = (c: number) => fmtMoney(c, d?.currency ?? 'EUR');
  const irA = (tab: string, texto: string) =>
    onOpenTab ? (
      <button type="button" onClick={() => onOpenTab(tab)} className="shrink-0 text-xs font-medium text-acc-soft hover:underline max-sm:py-1">
        {texto}
      </button>
    ) : null;

  return (
    <Section title="Servicios contratados" description={d?.account.planName ? `Plan ${d.account.planName}` : undefined}>
      {q.isLoading ? (
        <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2" aria-busy="true">
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
        </div>
      ) : q.isError || !d ? (
        <ErrorState compact title="No se han podido cargar los servicios" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : (
        <div className="flex flex-col gap-5 p-5">
          {d.pendingJobs > 0 && (
            <p className="flex items-center gap-2 rounded-lg border border-warn/25 bg-warn/[.08] px-3 py-2 text-xs text-warn">
              <Clock size={13} className="shrink-0" aria-hidden />
              {d.pendingJobs === 1 ? 'Hay 1 servicio pendiente de activar.' : `Hay ${d.pendingJobs} servicios pendientes de activar.`}
            </p>
          )}
          <div className={cx('grid grid-cols-1 gap-x-10 gap-y-6 sm:grid-cols-2', sinRecursos ? 'md:grid-cols-3' : 'xl:grid-cols-4')}>
            {!sinRecursos && (
              <Bloque icon={<Boxes size={15} />} titulo="Alojamiento">
                <Linea label="Proyectos" valor={usoDe(d.usage.projects, d.quota.maxProjects)} aviso={d.usage.projects > d.quota.maxProjects} />
                <Linea label="Servicios" valor={usoDe(d.usage.services, d.quota.maxServices)} aviso={d.usage.services > d.quota.maxServices} />
                <Linea label="Usuarios" valor={usoDe(d.usage.members, d.quota.maxMembers)} aviso={d.usage.members > d.quota.maxMembers} />
                <Linea label="CPU" valor={`${d.usage.cpuCores} de ${d.quota.cpuCores} núcleos`} aviso={d.usage.cpuCores > d.quota.cpuCores} />
                <Linea label="Memoria" valor={`${fmtMb(d.usage.memoryMb)} de ${fmtMb(d.quota.memoryMb)}`} aviso={d.usage.memoryMb > d.quota.memoryMb} />
                <Linea label="Disco" valor={`${fmtMb(d.usage.diskMb)} de ${fmtMb(d.quota.diskMb)}`} aviso={d.usage.diskMb > d.quota.diskMb} />
              </Bloque>
            )}

            <Bloque icon={<Mail size={15} />} titulo="Correo" accion={d.mail.clientId ? irA('correo', 'Gestionar') : isAdmin && d.mail.configured && !d.mail.error ? irA('correo', 'Activar') : null}>
              {d.mail.error ? (
                <p className="text-xs text-warn">No se ha podido consultar el correo en este momento.</p>
              ) : !d.mail.configured ? (
                isAdmin ? (
                  <p className="text-sm text-subtle">Mailway no está conectado.</p>
                ) : (
                  <StatusBadge size="sm" tone="neutral" label="Sin datos" />
                )
              ) : !d.mail.clientId ? (
                <p className="text-sm text-subtle">No contratado.</p>
              ) : (
                <>
                  <Linea label="Plan" valor={d.mail.plan ?? 'Sin plan'} />
                  <Linea label="Buzones" valor={usoCorreo(d.mail.mailboxes, d.mail.maxMailboxes)} />
                  <Linea label="Dominios" valor={String(d.mail.domains)} />
                </>
              )}
            </Bloque>

            <Bloque icon={<Sparkles size={15} />} titulo="IA" accion={irA('facturacion', 'Ver consumo')}>
              {d.ai.enabled ? (
                <>
                  <Linea label="Gasto del ciclo" valor={money(d.ai.spendCentsCycle)} aviso={d.ai.budgetCentsMonth != null && d.ai.spendCentsCycle >= d.ai.budgetCentsMonth} />
                  <Linea label="Tope mensual" valor={d.ai.budgetCentsMonth != null ? money(d.ai.budgetCentsMonth) : 'Sin tope'} />
                  <Linea label="Claves activas" valor={usoDe(d.ai.liveKeys, d.ai.maxKeys)} />
                </>
              ) : (
                <StatusBadge size="sm" tone="neutral" label="Desactivada" />
              )}
            </Bloque>

            <Bloque icon={<FileText size={15} />} titulo="Cuotas recurrentes" accion={irA('facturacion', 'Ver facturación')}>
              {d.subscriptions.length === 0 ? (
                <p className="text-sm text-subtle">Sin cuotas recurrentes.</p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {d.subscriptions.map((s) => (
                    <li key={s.id} className="flex items-baseline justify-between gap-3 text-sm">
                      <span className="min-w-0">
                        <span className="break-words text-txt">{s.qty !== 1 ? `${s.qty} × ${s.serviceGroup || s.name}` : s.serviceGroup || s.name}</span>
                        {s.status !== 'active' && <StatusBadge className="ml-1.5" tone={SUB_ESTADO[s.status].tone} label={SUB_ESTADO[s.status].label} />}
                      </span>
                      <span className="shrink-0 tnum text-sub">
                        {money(importeCuota(s))}
                        {s.interval === 'yearly' ? '/año' : '/mes'}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-2 border-t border-line pt-2">
                <Linea label="Total mensual" valor={money(d.mrrCents)} />
              </div>
            </Bloque>
          </div>

          {d.openQuotes.length > 0 && (
            <div className="border-t border-line pt-4">
            <Bloque icon={<FileText size={15} />} titulo="Presupuestos abiertos">
              <ul className="flex flex-col gap-1">
                {d.openQuotes.map((qt) => {
                  const texto = `${qt.number ? `${qt.number} · ` : ''}${qt.title}`;
                  return (
                    <li key={qt.id} className="flex items-baseline justify-between gap-3 text-sm">
                      {isAdmin ? (
                        <Link to={`/quotes/${encodeURIComponent(qt.id)}`} className="min-w-0 break-words font-medium text-acc-soft hover:underline">
                          {texto}
                        </Link>
                      ) : (
                        <span className="min-w-0 break-words text-txt">{texto}</span>
                      )}
                      <StatusBadge size="sm" className="self-center" {...estadoPresupuesto(qt.status as QuoteStatus, isAdmin)} />
                    </li>
                  );
                })}
              </ul>
            </Bloque>
            </div>
          )}
        </div>
      )}
    </Section>
  );
}
