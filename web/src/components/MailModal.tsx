import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertTriangle, ExternalLink, Mail, RefreshCw, Send, Unlink } from 'lucide-react';
import { api } from '../api';
import { MailAccountView, MailDomain, MailMailbox, MailWebmailAutoResult, ProjectMailView, Service } from '../types';
import { safeHref } from '../utils';
import BienvenidaDialog from './MailBienvenida';
import { Button, Chip, ConfirmModal, EmptyState, ErrorState, Modal, Skeleton, Tabs, useToast } from './ui';
import { ActivateForm } from './correo/ActivarCorreo';
import { CloudflareDialog } from './correo/CloudflareCorreo';
import { CredentialToRevoke, mailKey, SecretShown } from './correo/comun';
import { MailboxesTab } from './correo/PestanaBuzones';
import { ConnectTab } from './correo/PestanaConectar';
import { DomainsTab } from './correo/PestanaDominios';
import { WebmailPropioCard } from './correo/WebmailDominio';

/**
 * Correo del proyecto (integración con Mailway): activar el cliente de correo,
 * dominios con sus registros DNS (Cloudflare o fichero de zona) y su webmail en
 * `webmail.<dominio>` («Webmail propio», con el interruptor del webmail
 * automático), buzones, la conexión de los servicios por SMTP o por la API de
 * envío y la configuración inicial (enlace de bienvenida de la persona de
 * contacto). Los dominios de los servicios del proyecto se proponen como
 * dominios de correo. Los proyectos de una cuenta comparten el cliente de
 * correo de la cuenta: lo que se hace aquí vale para todos ellos.
 *
 * Las contraseñas y los enlaces de configuración se muestran UNA vez, en el
 * momento en que Mailway los genera: Skyway no los guarda ni puede volver a
 * mostrarlos.
 */

type MailTab = 'domains' | 'mailboxes' | 'connect';

/** «a», «a y b», «a, b y c»: nombres en una frase. */
function listaNombres(nombres: string[]): string {
  if (nombres.length <= 1) return nombres.join('');
  return `${nombres.slice(0, -1).join(', ')} y ${nombres[nombres.length - 1]}`;
}

export default function MailModal({
  open,
  onClose,
  projectId,
  projectName,
  services,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  projectName: string;
  services: Service[];
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<MailTab>('domains');
  // Diálogos secundarios: se pintan fuera del modal principal y, mientras
  // están abiertos, Esc o el clic fuera no deben cerrar también el de debajo.
  const [cfDomain, setCfDomain] = useState<MailDomain | null>(null);
  const [resetBox, setResetBox] = useState<MailMailbox | null>(null);
  const [deleteBox, setDeleteBox] = useState<MailMailbox | null>(null);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [revokeCred, setRevokeCred] = useState<CredentialToRevoke | null>(null);
  const [secret, setSecret] = useState<SecretShown | null>(null);
  const [webmailOffOpen, setWebmailOffOpen] = useState(false);
  const [welcomeOpen, setWelcomeOpen] = useState(false);
  const childOpen = !!cfDomain || !!resetBox || !!deleteBox || unlinkOpen || !!revokeCred || webmailOffOpen || welcomeOpen;

  const view = useQuery({
    queryKey: mailKey(projectId),
    queryFn: () => api.get<ProjectMailView>(`/projects/${projectId}/mail`),
    enabled: open,
    staleTime: 15_000,
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: mailKey(projectId) });

  // Al cerrar se olvida la contraseña mostrada (no debe seguir en pantalla al
  // volver) y se cierran los diálogos que dependían del panel.
  useEffect(() => {
    if (!open) {
      setSecret(null);
      setWelcomeOpen(false);
      setWebmailOffOpen(false);
    }
  }, [open]);

  const resetPassword = useMutation({
    mutationFn: (box: MailMailbox) =>
      api.post<{ password: string | null }>(`/projects/${projectId}/mail/mailboxes/${box.id}/password`),
    onSuccess: (res, box) => {
      setResetBox(null);
      if (res.password) setSecret({ mailboxId: box.id, email: box.email, password: res.password, reason: 'reset' });
      setTab('mailboxes');
      toast('Contraseña restablecida', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const deleteMailbox = useMutation({
    mutationFn: (box: MailMailbox) => api.del(`/projects/${projectId}/mail/mailboxes/${box.id}`),
    onSuccess: (_res, box) => {
      setDeleteBox(null);
      if (secret?.mailboxId === box.id) setSecret(null);
      invalidate();
      toast('Buzón eliminado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const unlink = useMutation({
    mutationFn: () => api.del(`/projects/${projectId}/mail/link`),
    onSuccess: () => {
      setUnlinkOpen(false);
      setSecret(null);
      invalidate();
      queryClient.invalidateQueries({ queryKey: ['mailOptions', projectId] });
      toast('Correo desactivado en el proyecto', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const revoke = useMutation({
    mutationFn: (c: CredentialToRevoke) =>
      api.del(
        c.kind === 'app'
          ? `/projects/${projectId}/mail/app-passwords/${c.item.id}`
          : `/projects/${projectId}/mail/api-keys/${c.item.id}`,
      ),
    onSuccess: (_res, c) => {
      setRevokeCred(null);
      invalidate();
      toast(c.kind === 'app' ? 'Contraseña de aplicación revocada' : 'Clave de API revocada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const webmailAuto = useMutation({
    mutationFn: (activo: boolean) =>
      api.put<MailWebmailAutoResult>(`/projects/${projectId}/mail/webmail-automatico`, { activo }),
    onSuccess: (res) => {
      setWebmailOffOpen(false);
      // El estado nuevo, sin esperar a releer el correo: el interruptor no parpadea.
      queryClient.setQueryData<ProjectMailView>(mailKey(projectId), (old) =>
        old?.summary ? { ...old, summary: { ...old.summary, webmail: { automatico: res.automatico, domains: res.domains } } } : old,
      );
      invalidate();
      queryClient.invalidateQueries({ queryKey: ['mailWebmail', projectId] });
      toast(
        !res.automatico
          ? 'Webmail automático desactivado.'
          : res.global
            ? 'Webmail automático activado. Las direcciones nuevas pueden tardar unos minutos en estar en servicio.'
            : 'Webmail automático activado para este cliente. No tendrá efecto mientras esté desactivado en Mailway para todo el servidor.',
        'ok',
      );
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const data = view.data;
  const canManage = !!data?.canManage;
  // Mailway envía la URL del panel: solo se pinta como enlace si es http(s).
  const panelHref = safeHref(data?.panelUrl);
  // Los proyectos de una cuenta comparten su cliente de correo: los textos lo dicen.
  const account = data?.account ?? null;
  const cuentaCompartida = account?.shared ? account.workspaceName : null;

  let body: React.ReactNode;
  if (view.isLoading) {
    body = (
      <div className="flex flex-col gap-3" aria-busy>
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-24 w-full rounded-lg" />
        <Skeleton className="h-24 w-full rounded-lg" />
      </div>
    );
  } else if (view.isError || !data) {
    body = (
      <ErrorState
        compact
        title="No se ha podido cargar el correo del proyecto"
        error={view.error}
        onRetry={() => view.refetch()}
        retrying={view.isFetching}
      />
    );
  } else if (!data.moduleEnabled) {
    body = (
      <EmptyState
        compact
        icon={<Mail />}
        title="El correo no está incluido en el plan"
        description="El plan de la cuenta de este proyecto no incluye el módulo «Correo». Ponte en contacto con el administrador de la plataforma para activarlo."
      />
    );
  } else if (!data.configured) {
    body = (
      <EmptyState
        compact
        icon={<Mail />}
        title="El correo no está configurado"
        description={
          data.isAdmin
            ? 'Conecta Skyway con tu instancia de Mailway para crear dominios de correo y buzones desde los proyectos.'
            : 'Un administrador de la plataforma debe conectar el servicio de correo antes de utilizarlo.'
        }
        action={
          data.isAdmin ? (
            <Link to="/settings#mailway" onClick={onClose} className="text-sm font-medium text-acc-soft hover:underline">
              Configurar Mailway
            </Link>
          ) : undefined
        }
      />
    );
  } else if (!data.linked) {
    body = (
      <>
        {data.notice && (
          <p className="mb-4 rounded-lg border border-warn/30 bg-warn/[.07] px-3 py-2 text-xs text-sub">{data.notice}</p>
        )}
        {canManage ? (
          <ActivateForm
            projectId={projectId}
            projectName={projectName}
            isAdmin={data.isAdmin}
            suggestedDomains={data.suggestedDomains ?? []}
            onDone={invalidate}
          />
        ) : (
          <EmptyState
            compact
            icon={<Mail />}
            title="El correo no está activado en este proyecto"
            description="Solicita su activación al propietario de la cuenta o a un administrador."
          />
        )}
      </>
    );
  } else if (!data.summary) {
    // Vinculado, pero Mailway no encuentra el cliente: se explica y se ofrece desactivarlo.
    body = (
      <div role="alert" className="flex flex-col items-center gap-3 px-2 py-6 text-center">
        <AlertTriangle size={22} className="text-warn" aria-hidden />
        <p className="max-w-md text-sm text-sub">{data.notice ?? 'No se ha podido leer el cliente de correo del proyecto.'}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => view.refetch()} loading={view.isFetching}>
            <RefreshCw size={12} /> Reintentar
          </Button>
          {canManage && (
            <Button size="sm" variant="ghost" onClick={() => setUnlinkOpen(true)}>
              <Unlink size={13} /> Desactivar correo
            </Button>
          )}
        </div>
      </div>
    );
  } else {
    const summary = data.summary;
    const blocked = data.accountSuspended || summary.client.suspended;
    body = (
      <div className="flex flex-col gap-4">
        {blocked && (
          <p role="alert" className="rounded-lg border border-warn/30 bg-warn/[.07] px-3 py-2 text-xs text-sub">
            {data.accountSuspended
              ? 'La cuenta de este proyecto está suspendida: no es posible crear dominios ni buzones, ni conectar servicios. Los servicios ya creados siguen funcionando.'
              : 'El cliente de correo de este proyecto está suspendido en Mailway: no es posible crear dominios ni buzones, ni conectar servicios.'}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-sub">
          <span className="min-w-0">
            Cliente de correo <span className="font-semibold text-txt">{summary.client.name}</span>
            {summary.plan && <> · plan {summary.plan.name}</>}
          </span>
          <span className="tnum flex flex-wrap items-center gap-1.5">
            <Chip size="sm">
              Dominios {summary.usage.domains}
              {summary.plan ? `/${summary.plan.maxDomains}` : ''}
            </Chip>
            <Chip size="sm">
              Buzones {summary.usage.mailboxes}
              {summary.plan ? `/${summary.plan.maxMailboxes}` : ''}
            </Chip>
            {summary.client.suspended && (
              <Chip size="sm" tone="err" dot>
                Suspendido
              </Chip>
            )}
          </span>
        </div>
        {account?.shared && <AccountNote account={account} />}
        {account?.ownClient && (
          <p role="note" className="rounded-lg border border-warn/30 bg-warn/[.07] px-3 py-2 text-xs leading-5 text-sub">
            <span className="font-medium text-txt">Este proyecto tiene su propio cliente en Mailway.</span> Los proyectos de una cuenta
            comparten su cliente de correo, pero este proyecto ya tenía el suyo y la cuenta «{account.workspaceName}» tenía otro
            («{account.ownClient.workspaceClientName}»): para no fusionarlos, se conserva y sigue funcionando igual. Para unificarlos,
            un administrador debe trasladar sus dominios y buzones en Mailway.
          </p>
        )}

        <Tabs
          className="-mx-5 px-3"
          tabs={[
            { key: 'domains', label: 'Dominios' },
            { key: 'mailboxes', label: 'Buzones' },
            { key: 'connect', label: 'Conectar a un servicio' },
          ]}
          active={tab}
          onChange={(k) => setTab(k as MailTab)}
        />

        {tab === 'domains' && (
          <DomainsTab
            projectId={projectId}
            blocked={blocked}
            canManage={canManage}
            isAdmin={data.isAdmin}
            domains={summary.domains}
            suggestedDomains={data.suggestedDomains ?? []}
            cloudflare={data.features?.cloudflare !== false}
            onInvalidate={invalidate}
            onCloudflare={setCfDomain}
            webmailPropio={
              // Solo con un Mailway que tiene el webmail automático (lo declara en sus funciones).
              typeof data.features?.webmailAutomatico === 'boolean' && summary.webmail ? (
                <WebmailPropioCard
                  webmail={summary.webmail}
                  globalOn={data.features.webmailAutomatico}
                  account={account}
                  canManage={canManage}
                  blocked={blocked}
                  pending={webmailAuto.isPending}
                  onChange={(activo) => (activo ? webmailAuto.mutate(true) : setWebmailOffOpen(true))}
                />
              ) : null
            }
          />
        )}
        {tab === 'mailboxes' && (
          <MailboxesTab
            projectId={projectId}
            blocked={blocked}
            view={data}
            secret={secret}
            onSecret={setSecret}
            onInvalidate={invalidate}
            onReset={setResetBox}
            onDelete={setDeleteBox}
            onGoDomains={() => setTab('domains')}
          />
        )}
        {tab === 'connect' && (
          <ConnectTab
            projectId={projectId}
            blocked={blocked}
            view={data}
            services={services}
            onClose={onClose}
            onGoMailboxes={() => setTab('mailboxes')}
            onRevoke={setRevokeCred}
          />
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3.5">
          {panelHref ? (
            <a
              href={panelHref}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs font-medium text-acc-soft hover:underline"
            >
              Abrir en Mailway <ExternalLink size={12} />
            </a>
          ) : (
            <span />
          )}
          {canManage && (
            <span className="flex flex-wrap items-center gap-1.5">
              {/* Solo con un Mailway que admite los enlaces de bienvenida, y no si
                  el cliente accede con su cuenta Nubimio: no hay acceso que crear. */}
              {data.features?.cuentaNubimioObligatoria ? (
                <span className="text-xs text-subtle">El cliente accede a Mailway con su cuenta Nubimio: no necesita un enlace de bienvenida.</span>
              ) : (
                data.features?.invites && (
                  <Button variant="secondary" size="sm" onClick={() => setWelcomeOpen(true)}>
                    <Send size={12} /> Enviar configuración inicial
                  </Button>
                )
              )}
              <Button variant="ghost" size="sm" onClick={() => setUnlinkOpen(true)} className="text-sub">
                <Unlink size={13} /> Desactivar correo
              </Button>
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      <Modal
        open={open}
        onClose={() => {
          if (!childOpen) onClose();
        }}
        title="Correo del proyecto"
        wide
      >
        {body}
      </Modal>

      {cfDomain && (
        <CloudflareDialog
          projectId={projectId}
          domain={cfDomain}
          canManage={canManage}
          onClose={() => setCfDomain(null)}
          onApplied={invalidate}
        />
      )}

      <ConfirmModal
        open={!!resetBox}
        onClose={() => setResetBox(null)}
        onConfirm={() => resetBox && resetPassword.mutate(resetBox)}
        loading={resetPassword.isPending}
        title="Restablecer contraseña"
        message={`Se generará una contraseña nueva para ${resetBox?.email ?? ''}. Los dispositivos y programas configurados con la contraseña actual dejarán de conectar hasta que se configuren con la nueva.`}
        confirmLabel="Restablecer contraseña"
        confirmVariant="secondary"
      />

      <ConfirmModal
        open={!!deleteBox}
        onClose={() => setDeleteBox(null)}
        onConfirm={() => deleteBox && deleteMailbox.mutate(deleteBox)}
        loading={deleteMailbox.isPending}
        title="Eliminar buzón"
        message={`Se eliminará ${deleteBox?.email ?? ''} con todos sus mensajes. Las claves de API que Skyway creó con este buzón como remitente se revocarán, y los servicios que envíen con él dejarán de poder hacerlo. Esta acción no se puede deshacer.`}
        confirmLabel="Eliminar buzón"
      />

      <ConfirmModal
        open={unlinkOpen}
        onClose={() => setUnlinkOpen(false)}
        onConfirm={() => unlink.mutate()}
        loading={unlink.isPending}
        title="Desactivar el correo del proyecto"
        message={
          cuentaCompartida
            ? `El proyecto dejará de utilizar el cliente de correo de la cuenta «${cuentaCompartida}». Los dominios, buzones y mensajes se conservan en Mailway y los demás proyectos de la cuenta lo siguen utilizando. Si vuelves a activar el correo más adelante, el proyecto se vinculará de nuevo a este mismo cliente.`
            : 'El proyecto dejará de estar vinculado a su cliente de correo. Los dominios, buzones y mensajes se conservan en Mailway y el correo sigue funcionando; solo deja de gestionarse desde Skyway. Si vuelves a activar el correo más adelante, podrás recuperar este mismo cliente con sus dominios y buzones.'
        }
        confirmLabel="Desactivar correo"
        confirmVariant="secondary"
      />

      <ConfirmModal
        open={webmailOffOpen}
        onClose={() => setWebmailOffOpen(false)}
        onConfirm={() => webmailAuto.mutate(false)}
        loading={webmailAuto.isPending}
        title="Desactivar el webmail automático"
        message={`Las direcciones de webmail que Mailway creó automáticamente para ${
          cuentaCompartida ? `la cuenta «${cuentaCompartida}» (todos sus proyectos)` : 'este proyecto'
        } dejarán de funcionar y los titulares de los buzones volverán a utilizar el webmail general. También se eliminarán los registros DNS que Mailway creó para ellas. Si vuelves a activarlo, se crearán de nuevo. Los webmail configurados manualmente se conservan.`}
        confirmLabel="Desactivar"
      />

      {welcomeOpen && (
        <BienvenidaDialog
          projectId={projectId}
          clientName={data?.summary?.client.name ?? null}
          workspaceName={account?.workspaceName ?? null}
          shared={!!account?.shared}
          blocked={!!data?.accountSuspended || !!data?.summary?.client.suspended}
          cuentaNubimio={!!data?.features?.cuentaNubimioObligatoria}
          onClose={() => setWelcomeOpen(false)}
        />
      )}

      <ConfirmModal
        open={!!revokeCred}
        onClose={() => setRevokeCred(null)}
        onConfirm={() => revokeCred && revoke.mutate(revokeCred)}
        loading={revoke.isPending}
        title={revokeCred?.kind === 'key' ? 'Revocar clave de API' : 'Revocar contraseña de aplicación'}
        message={
          revokeCred
            ? `«${revokeCred.item.name}» (${revokeCred.kind === 'key' ? revokeCred.item.senderEmail : revokeCred.item.email}) dejará de funcionar de inmediato. Los servicios que la utilicen no podrán enviar correo hasta que se vuelvan a conectar.`
            : ''
        }
        confirmLabel="Revocar"
      />
    </>
  );
}

// ---------- cliente de la cuenta ----------

/** El cliente de correo es el de la cuenta: lo comparten sus proyectos con el correo activado. */
function AccountNote({ account }: { account: MailAccountView }) {
  const otros = account.projects.map((p) => `«${p.name}»`);
  return (
    <p className="text-xs leading-5 text-subtle">
      Es el cliente de correo de la cuenta «{account.workspaceName}»:{' '}
      {otros.length > 0
        ? `también lo ${otros.length === 1 ? 'utiliza el proyecto' : 'utilizan los proyectos'} ${listaNombres(otros)}.`
        : 'lo comparten todos sus proyectos con el correo activado.'}{' '}
      Los dominios, los buzones y el plan son los mismos en todos ellos.
    </p>
  );
}
