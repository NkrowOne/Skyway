import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ExternalLink, Globe, Lock, Mail } from 'lucide-react';
import { api } from '../../api';
import { serviciosQueryKey } from '../../lanzamiento';
import { CorreoActivo, CorreoVista, ESTADO_DOMINIO_LABEL, ESTADO_DOMINIO_TONO, mensajeErrorCorreo, ServiciosDeCuenta, usoCorreo } from '../../cuenta';
import { safeHref } from '../../utils';
import { Button, EmptyState, ErrorState, Skeleton, StatusBadge } from '../ui';
import { ActivarCorreoModal } from './ActivarCorreo';
import { ActividadMailway } from './ActividadMailway';
import { AliasCorreo } from './AliasCorreo';
import { BuzonesCorreo } from './BuzonesCorreo';

/**
 * Pestaña «Correo» de la ficha: lo mismo para la administración y para el
 * propietario de la cuenta, salvo «Activar el correo» y «Actividad en
 * Mailway», que son solo de administración. Si la administración desactiva el
 * autoservicio, el propietario lo ve en solo lectura.
 */
export function CorreoTab({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const queryClient = useQueryClient();
  const [activando, setActivando] = useState(false);
  const q = useQuery({
    queryKey: ['ws-mail', workspaceId],
    queryFn: () => api.get<CorreoVista>(`/workspaces/${workspaceId}/mail`),
  });
  // Con el correo sin activar, distingue «Mailway no está conectado» de «la cuenta no lo tiene».
  const estado = useQuery({
    queryKey: ['mailway-status'],
    queryFn: () => api.get<{ configured: boolean }>('/mailway/status'),
    enabled: q.data?.enabled === false,
    staleTime: 60_000,
  });
  /*
   * Con Mailway caído, la vista del correo responde «sin correo» si la cuenta
   * no tiene un vínculo local (lo resuelve por su referencia en Mailway). Los
   * servicios de la cuenta sí dicen que Mailway no responde: así no se ofrece
   * «Activar el correo» a una cuenta que quizá ya lo tiene.
   */
  const servicios = useQuery({
    queryKey: serviciosQueryKey(workspaceId),
    queryFn: () => api.get<ServiciosDeCuenta>(`/workspaces/${workspaceId}/services`),
    enabled: q.data?.enabled === false,
    staleTime: 30_000,
  });
  const refrescar = () => {
    queryClient.invalidateQueries({ queryKey: ['ws-mail', workspaceId] });
    queryClient.invalidateQueries({ queryKey: ['ws-mail-activity', workspaceId] });
    queryClient.invalidateQueries({ queryKey: serviciosQueryKey(workspaceId) });
    queryClient.invalidateQueries({ queryKey: ['ws-timeline', workspaceId] });
  };

  if (q.isLoading) {
    return (
      <div className="flex flex-col gap-5" aria-busy="true">
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }
  if (q.isError || !q.data) {
    return (
      <div className="card">
        <ErrorState title="No se ha podido cargar el correo de la cuenta" error={mensajeErrorCorreo(q.error)} onRetry={() => q.refetch()} retrying={q.isFetching} />
      </div>
    );
  }

  const correo = q.data;
  if (!correo.enabled && servicios.data?.mail.error) {
    return (
      <div className="card">
        <ErrorState
          title="No se ha podido comprobar el correo de la cuenta"
          error="No se ha podido conectar con el servidor de correo. Vuelve a intentarlo más tarde."
          onRetry={() => {
            void q.refetch();
            void servicios.refetch();
          }}
          retrying={q.isFetching || servicios.isFetching}
        />
      </div>
    );
  }
  if (!correo.enabled) {
    const sinMailway = estado.data?.configured === false;
    return (
      <div className="card">
        <EmptyState
          icon={<Mail />}
          title="La cuenta no tiene correo"
          description={
            isAdmin
              ? sinMailway
                ? 'Mailway no está conectado. Conéctalo en Ajustes → Correo (Mailway) para activar el correo de las cuentas.'
                : 'Activa el correo para crear buzones y alias con los dominios de la cuenta.'
              : 'El correo profesional no está contratado. Solicítalo a la administración.'
          }
          action={
            isAdmin ? (
              sinMailway ? (
                <Link to="/settings#mailway" className="text-sm font-medium text-acc-soft hover:underline">
                  Ir a Ajustes
                </Link>
              ) : (
                <Button onClick={() => setActivando(true)} disabled={estado.isLoading || servicios.isLoading}>
                  Activar el correo
                </Button>
              )
            ) : undefined
          }
        />
        {isAdmin && (
          <ActivarCorreoModal
            workspaceId={workspaceId}
            open={activando}
            onClose={() => setActivando(false)}
            onDone={() => {
              setActivando(false);
              refrescar();
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <ResumenCorreo correo={correo} isAdmin={isAdmin} />
      <BuzonesCorreo workspaceId={workspaceId} correo={correo} onChanged={refrescar} />
      <AliasCorreo workspaceId={workspaceId} correo={correo} onChanged={refrescar} />
      {isAdmin && <ActividadMailway workspaceId={workspaceId} />}
    </div>
  );
}

function Cifra({ label, valor }: { label: string; valor: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-line px-3 py-2.5">
      <p className="text-xs text-subtle">{label}</p>
      <p className="mt-0.5 tnum text-lg font-semibold">{valor}</p>
    </div>
  );
}

function ResumenCorreo({ correo, isAdmin }: { correo: CorreoActivo; isAdmin: boolean }) {
  const webmail = safeHref(correo.webmailUrl);
  return (
    <section className="card p-5">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Correo de la cuenta</h2>
          <p className="mt-0.5 text-xs text-subtle">{correo.plan ? `Plan ${correo.plan}` : 'Sin plan de correo asignado'}</p>
        </div>
        {webmail && (
          <a href={webmail} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-xs font-medium text-acc-soft hover:underline">
            Abrir el correo web <ExternalLink size={12} aria-hidden />
          </a>
        )}
      </div>

      {!correo.canManage && (
        <p className="mt-3 flex items-start gap-2 rounded-lg border border-line bg-surface2 px-3 py-2 text-xs leading-5 text-sub">
          <Lock size={13} className="mt-0.5 shrink-0" aria-hidden />
          {isAdmin
            ? 'El cliente de correo está suspendido en Mailway: no admite cambios hasta que se reactive.'
            : 'Solo lectura. Para crear o cambiar buzones y alias, solicítalo a la administración.'}
        </p>
      )}

      <div className="mt-4 grid grid-cols-3 gap-2">
        <Cifra label="Buzones" valor={usoCorreo(correo.usage.mailboxes, correo.limits.maxMailboxes)} />
        <Cifra label="Alias" valor={usoCorreo(correo.usage.aliases, correo.limits.maxAliases)} />
        <Cifra label="Dominios" valor={usoCorreo(correo.usage.domains, correo.limits.maxDomains)} />
      </div>

      <div className="mt-4">
        <p className="mb-1.5 text-xs font-medium text-sub">Dominios</p>
        {correo.domains.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line bg-bg px-3 py-3 text-xs text-subtle">
            El cliente de correo todavía no tiene dominios. {isAdmin ? 'Añádelos desde Mailway o desde la pestaña «Correo» de un proyecto.' : 'Solicita a la administración que añada el dominio.'}
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {correo.domains.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
                <span className="flex min-w-0 items-center gap-2 text-sm">
                  <Globe size={13} className="shrink-0 text-subtle" aria-hidden />
                  <span className="break-all">{d.domain}</span>
                </span>
                <StatusBadge tone={ESTADO_DOMINIO_TONO[d.status]} label={ESTADO_DOMINIO_LABEL[d.status]} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
