import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Cloud, ExternalLink, Globe, RefreshCw, Star } from 'lucide-react';
import { api } from '../../api';
import {
  MailAccountView,
  MailAutoDnsResult,
  MailDomain,
  MailWebmail,
  MailWebmailAuto,
  MailWebmailCloudflareResult,
  MailWebmailStatus,
  MailWebmailView,
} from '../../types';
import { cx, fmtDateTime, safeHref, Tone } from '../../utils';
import { avisoDnsCorreo } from '../DnsAutoResult';
import { Button, Chip, CopyButton, ErrorState, Skeleton, Toggle, useToast } from '../ui';
import { mailKey } from './comun';

/** El webmail en `webmail.<dominio>` y el interruptor del webmail automático. */

/** Estados del webmail con el dominio del cliente, en el orden en que los recorre. */
const WEBMAIL_STATUS: Record<MailWebmailStatus, { tone: Tone; label: string }> = {
  pending_dns: { tone: 'warn', label: 'Esperando DNS' },
  issuing: { tone: 'info', label: 'Emitiendo certificado' },
  active: { tone: 'ok', label: 'En servicio' },
  error: { tone: 'err', label: 'Con error' },
};

/**
 * Webmail propio: los webmail de marca del cliente de correo (`webmail.<dominio>`)
 * y el interruptor del webmail automático de Mailway, que los da de alta solo
 * para cada dominio con la propiedad comprobada, con su registro DNS. Es un
 * ajuste del cliente de correo: en una cuenta, vale para todos sus proyectos.
 */
export function WebmailPropioCard({
  webmail,
  globalOn,
  account,
  canManage,
  blocked,
  pending,
  onChange,
}: {
  webmail: MailWebmailAuto;
  /** Interruptor global de Mailway: apagado, el del cliente no tiene efecto. */
  globalOn: boolean;
  account: MailAccountView | null;
  canManage: boolean;
  blocked: boolean;
  pending: boolean;
  onChange: (activo: boolean) => void;
}) {
  return (
    <div className="rounded-lg border border-line bg-bg">
      <div className="px-3.5 py-3">
        <p className="flex items-center gap-1.5 text-sm font-medium text-txt">
          <Globe size={14} className="shrink-0 text-subtle" aria-hidden /> Webmail propio
        </p>
        <p className="mt-0.5 text-xs leading-5 text-subtle">
          Los titulares de los buzones acceden al webmail con el dominio de la empresa, en webmail.&lt;dominio&gt;, con un certificado
          propio.
          {account?.shared ? ` Es un ajuste del cliente de correo de la cuenta «${account.workspaceName}»: se aplica a todos sus proyectos.` : ''}
        </p>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-line/60 px-3.5 py-2.5">
        <div className="min-w-0">
          <p className="text-sm text-txt">Crear el webmail automáticamente</p>
          <p className="mt-0.5 text-xs leading-5 text-subtle">
            Mailway crea el webmail de cada dominio en cuanto se comprueba su propiedad. Al desactivarlo, se retiran los que creó
            automáticamente.
          </p>
        </div>
        <Toggle
          checked={webmail.automatico}
          onChange={onChange}
          // Encenderlo da de alta nombres: no con la cuenta o el cliente suspendidos. Apagarlo, siempre.
          disabled={!canManage || pending || (blocked && !webmail.automatico)}
          label="Crear el webmail automáticamente"
        />
      </div>
      {(!globalOn || !canManage) && (
        <div className="space-y-1 border-t border-line/60 px-3.5 py-2.5 text-xs leading-5">
          {!globalOn && (
            <p className="text-warn">
              El webmail automático está desactivado para todo el servidor en Mailway: este ajuste se guarda, pero no tiene efecto hasta
              que se active allí.
            </p>
          )}
          {!canManage && <p className="text-subtle">Solo el propietario de la cuenta o un administrador puede cambiarlo.</p>}
        </div>
      )}
      {webmail.domains.length === 0 ? (
        <p className="border-t border-line/60 px-3.5 py-2.5 text-xs leading-5 text-subtle">
          {webmail.automatico && globalOn
            ? 'Todavía no hay ningún webmail propio: se creará automáticamente para cada dominio en cuanto se compruebe su propiedad.'
            : 'No hay ningún webmail propio. Se puede configurar en cada dominio, en «Webmail en webmail.<dominio>».'}
        </p>
      ) : (
        webmail.domains.map((d) => {
          const st = WEBMAIL_STATUS[d.status] ?? WEBMAIL_STATUS.error;
          const href = safeHref(d.url);
          const nota = d.conflict ?? (d.status !== 'active' ? d.detail : '');
          return (
            <div key={d.hostname} className="border-t border-line/60 px-3.5 py-2.5 text-xs">
              <p className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 break-all font-mono text-sm text-txt">{d.hostname}</span>
                <Chip size="sm" tone={st.tone} dot>
                  {st.label}
                </Chip>
                {d.isPrimary && <Chip size="sm">Principal</Chip>}
                {d.automatico && <Chip size="sm">Automático</Chip>}
                {href && (
                  <a
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-acc-soft hover:underline"
                  >
                    Abrir <ExternalLink size={12} />
                  </a>
                )}
              </p>
              {nota && <p className={cx('mt-1 leading-5', d.conflict ? 'text-warn' : 'text-subtle')}>{nota}</p>}
            </div>
          );
        })
      )}
    </div>
  );
}

/**
 * Webmail del dominio en `webmail.<dominio>` (marca blanca de Mailway): los
 * titulares entran al webmail con el dominio de su empresa y un certificado
 * propio. Se consulta al desplegar la sección: cada consulta pasa por Mailway.
 */
export function WebmailSection({
  projectId,
  domain,
  blocked,
  canManage,
  cloudflare,
}: {
  projectId: string;
  domain: MailDomain;
  blocked: boolean;
  canManage: boolean;
  cloudflare: boolean;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const base = `/projects/${projectId}/mail/domains/${domain.id}/webmail`;
  const view = useQuery({
    queryKey: ['mailWebmail', projectId, domain.id],
    queryFn: () => api.get<MailWebmailView>(base),
    staleTime: 15_000,
  });
  // Marcar uno como principal cambia también los de los demás dominios, y la
  // tarjeta «Webmail propio» lee el resumen del correo: se refrescan los dos.
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['mailWebmail', projectId] });
    void queryClient.invalidateQueries({ queryKey: mailKey(projectId) });
  };
  const onError = (err: Error) => toast(err.message, 'err');

  const create = useMutation({
    mutationFn: () =>
      api.post<{ webmail: MailWebmail; cloudflare?: MailAutoDnsResult | null; cloudflareReason?: string | null }>(base),
    onSuccess: (res) => {
      refresh();
      // Para un administrador, Skyway pide a la vez el registro en Cloudflare.
      const aviso = avisoDnsCorreo(res.webmail.hostname, res.cloudflare, res.cloudflareReason);
      toast(
        aviso && res.cloudflare
          ? `Webmail ${res.webmail.hostname} configurado.`
          : `Webmail ${res.webmail.hostname} configurado. Crea su registro DNS para ponerlo en servicio.`,
        'ok',
      );
      if (aviso) toast(aviso.message, aviso.kind);
    },
    onError,
  });

  const verify = useMutation({
    mutationFn: () => api.post<{ webmail: MailWebmail }>(`${base}/verify`),
    onSuccess: (res) => {
      refresh();
      const st = WEBMAIL_STATUS[res.webmail.status] ?? WEBMAIL_STATUS.error;
      toast(
        `Estado de ${res.webmail.hostname}: ${st.label}`,
        res.webmail.status === 'active' ? 'ok' : res.webmail.status === 'error' ? 'err' : 'info',
      );
    },
    onError,
  });

  const applyCf = useMutation({
    mutationFn: () => api.post<MailWebmailCloudflareResult>(`${base}/cloudflare`),
    onSuccess: (res) => {
      refresh();
      if (res.errors.length > 0) toast(res.errors.map((e) => e.error).join(' '), 'err');
      else if (res.skipped.length > 0) toast(`No se ha creado el registro: ${res.skipped.map((s) => s.reason).join(' ')}`, 'err');
      else if (res.applied.length > 0) toast('Registro DNS creado en Cloudflare. La propagación puede tardar unos minutos.', 'ok');
      else toast('El registro DNS ya existía en Cloudflare con el valor correcto.', 'info');
    },
    onError,
  });

  const primary = useMutation({
    mutationFn: () => api.post<{ webmail: MailWebmail }>(`${base}/primary`),
    onSuccess: (res) => {
      refresh();
      toast(`${res.webmail.hostname} es ahora el webmail principal del cliente de correo.`, 'ok');
    },
    onError,
  });

  if (view.isLoading) return <Skeleton className="h-16 w-full rounded-md" />;
  if (view.isError || !view.data) {
    return (
      <ErrorState
        compact
        title="No se ha podido consultar el webmail"
        error={view.error}
        onRetry={() => view.refetch()}
        retrying={view.isFetching}
      />
    );
  }

  const { hostname, webmail, conflict } = view.data;

  if (!webmail) {
    return (
      <div className="flex flex-col gap-2 text-xs leading-5 text-sub">
        <p>
          Opcional. Los titulares de los buzones podrán acceder al webmail en{' '}
          <span className="break-all font-mono text-txt">{hostname}</span>, con un certificado propio, en lugar de en la dirección
          general del servicio de correo.
        </p>
        {conflict ? (
          <p className="text-warn">{conflict}</p>
        ) : domain.ownershipPending ? (
          <p className="text-warn">Antes es necesario comprobar la propiedad del dominio. Los pasos se indican en esta misma ficha.</p>
        ) : null}
        {canManage ? (
          <div>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => create.mutate()}
              loading={create.isPending}
              disabled={!!conflict || domain.ownershipPending || blocked}
            >
              <Globe size={12} /> Configurar webmail
            </Button>
          </div>
        ) : (
          <p className="text-subtle">Solo el propietario de la cuenta o un administrador puede configurarlo.</p>
        )}
      </div>
    );
  }

  const st = WEBMAIL_STATUS[webmail.status] ?? WEBMAIL_STATUS.error;
  const webmailHref = safeHref(webmail.url);

  return (
    <div className="flex flex-col gap-2 text-xs leading-5">
      <p className="flex flex-wrap items-center gap-2">
        <span className="break-all font-mono font-medium text-txt">{webmail.hostname}</span>
        <Chip size="sm" tone={st.tone} dot>
          {st.label}
        </Chip>
        {webmail.isPrimary && <Chip size="sm">Principal</Chip>}
      </p>
      {webmail.kind === 'panel' && (
        <p className="text-subtle">Este nombre está configurado en Mailway como acceso al panel, no al webmail.</p>
      )}
      {webmail.detail && (
        <p className="text-sub">
          {webmail.detail}
          {webmail.lastCheckedAt ? <span className="text-subtle"> · comprobado {fmtDateTime(webmail.lastCheckedAt)}</span> : null}
        </p>
      )}
      {conflict && <p className="text-warn">{conflict}</p>}

      {webmail.status !== 'active' && webmail.instructions.length > 0 && (
        <>
          <p className="text-subtle">
            Crea este registro en el proveedor de DNS del dominio y pulsa «Comprobar». El certificado se emite automáticamente
            cuando el registro apunta al servidor.
          </p>
          <div className="overflow-hidden rounded-md border border-line">
            {webmail.instructions.map((i, idx) => (
              <div key={`${i.type}-${i.name}-${idx}`} className="border-b border-line/60 bg-surface px-3 py-2 last:border-b-0">
                <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:gap-3">
                  <span className="w-14 shrink-0 font-mono font-semibold text-txt">{i.type}</span>
                  <span className="flex min-w-0 items-start gap-1 sm:w-48 sm:shrink-0">
                    <span className="min-w-0 break-all font-mono text-sub">{i.name}</span>
                    <CopyButton value={i.name} title="Copiar nombre" className="-my-0.5 shrink-0" />
                  </span>
                  <span className="flex min-w-0 flex-1 items-start gap-1">
                    <span className="min-w-0 flex-1 break-all font-mono text-txt">{i.value}</span>
                    <CopyButton value={i.value} title="Copiar valor" className="-my-0.5 shrink-0" />
                  </span>
                </div>
                {(i.recommended || i.help) && (
                  <p className="mt-1 text-subtle">
                    {i.recommended && (
                      <Chip size="sm" tone="ok" dot className="mr-1.5 align-middle">
                        Recomendado
                      </Chip>
                    )}
                    {i.help}
                  </p>
                )}
              </div>
            ))}
          </div>
        </>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="secondary" onClick={() => verify.mutate()} loading={verify.isPending}>
          <RefreshCw size={12} /> Comprobar
        </Button>
        {cloudflare && canManage && webmail.status !== 'active' && (
          <Button size="sm" variant="secondary" onClick={() => applyCf.mutate()} loading={applyCf.isPending} disabled={!!conflict}>
            <Cloud size={12} /> Crear registro en Cloudflare
          </Button>
        )}
        {canManage && webmail.status === 'active' && !webmail.isPrimary && !conflict && (
          <Button size="sm" variant="ghost" onClick={() => primary.mutate()} loading={primary.isPending}>
            <Star size={12} /> Marcar como principal
          </Button>
        )}
        {/* Con el nombre en otro servicio, el enlace llevaría a ese servicio y no al webmail. */}
        {webmailHref && !conflict && (
          <a
            href={webmailHref}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 px-1 font-medium text-acc-soft hover:underline"
          >
            Abrir webmail <ExternalLink size={12} />
          </a>
        )}
      </div>
    </div>
  );
}
