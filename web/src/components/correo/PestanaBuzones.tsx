import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Inbox, KeyRound, Link2, MoreHorizontal, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { MailMailbox, ProjectMailView } from '../../types';
import { cx, fmtBytes } from '../../utils';
import { Button, Chip, CopyButton, EmptyState, Menu, MenuItem, Skeleton, useToast } from '../ui';
import { SecretShown } from './comun';

/** Pestaña «Buzones» del correo: alta, contraseñas y enlaces de configuración. */

/**
 * Buzones que casi todo dominio necesita. Sin postmaster ni abuse: son de la
 * administración del dominio y solo los crea un administrador de la plataforma.
 */
const BUZONES_HABITUALES = ['info', 'contacto', 'no-reply'];

export function MailboxesTab({
  projectId,
  blocked,
  view,
  secret,
  onSecret,
  onInvalidate,
  onReset,
  onDelete,
  onGoDomains,
}: {
  projectId: string;
  blocked: boolean;
  view: ProjectMailView;
  secret: SecretShown | null;
  onSecret: (s: SecretShown | null) => void;
  onInvalidate: () => void;
  onReset: (m: MailMailbox) => void;
  onDelete: (m: MailMailbox) => void;
  onGoDomains: () => void;
}) {
  const toast = useToast();
  const summary = view.summary!;
  const [domainId, setDomainId] = useState(summary.domains[0]?.id ?? '');
  const [localPart, setLocalPart] = useState('');
  const [displayName, setDisplayName] = useState('');
  const selectedDomain = summary.domains.find((d) => d.id === domainId) ?? summary.domains[0];
  // Los habituales que el dominio elegido aún no tiene.
  const habituales = BUZONES_HABITUALES.filter(
    (l) => !summary.mailboxes.some((m) => m.domainId === selectedDomain?.id && m.localPart === l),
  );

  const create = useMutation({
    mutationFn: () =>
      api.post<{ mailbox: MailMailbox; password: string | null }>(`/projects/${projectId}/mail/mailboxes`, {
        domainId: selectedDomain?.id,
        localPart: localPart.trim(),
        displayName: displayName.trim() || undefined,
      }),
    onSuccess: (res) => {
      setLocalPart('');
      setDisplayName('');
      onInvalidate();
      if (res.password) onSecret({ mailboxId: res.mailbox.id, email: res.mailbox.email, password: res.password, reason: 'created' });
      toast(`Buzón ${res.mailbox.email} creado`, 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (summary.domains.length === 0) {
    return (
      <EmptyState
        compact
        className="rounded-lg border border-dashed border-line"
        icon={<Inbox />}
        title="Añade primero un dominio"
        description="Los buzones se crean sobre un dominio del proyecto."
        action={
          <Button size="sm" variant="secondary" onClick={onGoDomains}>
            Ir a Dominios
          </Button>
        }
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {secret && <SecretPanel projectId={projectId} secret={secret} onDismiss={() => onSecret(null)} />}

      {view.canManage ? (
        <form
          className="flex flex-col gap-2 rounded-lg border border-line bg-bg p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (localPart.trim() && selectedDomain && !blocked && !selectedDomain.ownershipPending) create.mutate();
          }}
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <input
                className="input min-w-0 flex-1 font-mono text-xs"
                placeholder="info"
                value={localPart}
                onChange={(e) => setLocalPart(e.target.value)}
                aria-label="Nombre del buzón"
                autoCapitalize="none"
                spellCheck={false}
              />
              <span className="shrink-0 text-xs text-subtle">@</span>
              {summary.domains.length === 1 ? (
                <span className="min-w-0 truncate font-mono text-xs text-sub">{selectedDomain?.domain}</span>
              ) : (
                <select
                  className="input min-w-0 flex-1 font-mono text-xs"
                  value={selectedDomain?.id ?? ''}
                  onChange={(e) => setDomainId(e.target.value)}
                  aria-label="Dominio del buzón"
                >
                  {summary.domains.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.domain}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <input
              className="input sm:w-44"
              placeholder="Nombre visible (opcional)"
              value={displayName}
              maxLength={80}
              onChange={(e) => setDisplayName(e.target.value)}
              aria-label="Nombre visible"
            />
            <Button
              type="submit"
              loading={create.isPending}
              disabled={!localPart.trim() || blocked || !!selectedDomain?.ownershipPending}
              className="max-sm:h-11"
            >
              <Inbox size={13} /> Crear buzón
            </Button>
          </div>
          {habituales.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-subtle">
              <span className="font-medium text-sub">Buzones habituales:</span>
              {habituales.map((l) => (
                <button
                  key={l}
                  type="button"
                  onClick={() => setLocalPart(l)}
                  title={`Utilizar «${l}» como nombre del buzón`}
                  aria-label={`Utilizar «${l}» como nombre del buzón`}
                  className="press rounded-md border border-line bg-surface2/60 px-2 py-0.5 font-mono text-xs text-sub transition-colors hover:border-acc/40 hover:text-txt max-sm:py-1.5"
                >
                  {l}
                </button>
              ))}
            </div>
          )}
          {!view.isAdmin && (
            <p className="text-xs text-subtle">
              Los nombres reservados a la administración del dominio (postmaster, abuse, admin, hostmaster, webmaster, root…) solo
              los puede crear un administrador de la plataforma.
            </p>
          )}
          {selectedDomain?.ownershipPending ? (
            <p className="text-xs text-warn">
              La propiedad del dominio {selectedDomain.domain} está pendiente de comprobar: no es posible crear buzones en él hasta
              verificarla. Los pasos se indican en la pestaña «Dominios».
            </p>
          ) : selectedDomain && selectedDomain.status !== 'active' && (
            <p className="text-xs text-warn">
              El dominio {selectedDomain.domain} aún no está verificado: el buzón no recibirá correo hasta que sus registros DNS sean
              correctos.
            </p>
          )}
        </form>
      ) : (
        <p className="rounded-lg border border-line bg-bg px-3 py-2.5 text-xs text-sub">
          Solo el propietario de la cuenta o un administrador puede crear buzones. Desde aquí puedes enviar a cada titular el enlace de
          configuración de su buzón.
        </p>
      )}

      {summary.mailboxes.length === 0 ? (
        <EmptyState
          compact
          className="rounded-lg border border-dashed border-line"
          icon={<Inbox />}
          title="Todavía no hay buzones"
          description="Crea el primer buzón del proyecto, por ejemplo info o contacto."
        />
      ) : (
        <div className="rounded-lg border border-line">
          {summary.mailboxes.map((m) => (
            <MailboxRow
              key={m.id}
              projectId={projectId}
              mailbox={m}
              canManage={view.canManage}
              onReset={() => onReset(m)}
              onDelete={() => onDelete(m)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function MailboxRow({
  projectId,
  mailbox,
  canManage,
  onReset,
  onDelete,
}: {
  projectId: string;
  mailbox: MailMailbox;
  canManage: boolean;
  onReset: () => void;
  onDelete: () => void;
}) {
  const toast = useToast();
  const [menuOpen, setMenuOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const quotaBytes = mailbox.quotaMb * 1024 * 1024;
  const pct = mailbox.usedBytes != null && quotaBytes > 0 ? Math.min(100, (mailbox.usedBytes / quotaBytes) * 100) : null;

  const setupLink = useMutation({
    mutationFn: () => api.post<{ url: string }>(`/projects/${projectId}/mail/mailboxes/${mailbox.id}/setup-link`, {}),
    onSuccess: (res) => setLinkUrl(res.url),
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <div className="border-b border-line/60 bg-bg px-3.5 py-2.5 last:border-b-0">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2">
            <span className="break-all font-mono text-sm text-txt">{mailbox.email}</span>
            {mailbox.status === 'suspended' && (
              <Chip size="sm" tone="err" dot>
                Suspendido
              </Chip>
            )}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-subtle">
            {mailbox.displayName && <span className="truncate">{mailbox.displayName}</span>}
            <span className="tnum flex items-center gap-1.5">
              {pct != null && (
                <span aria-hidden className="h-1 w-16 overflow-hidden rounded-full bg-surface3">
                  <span
                    className={cx('block h-full rounded-full', pct >= 90 ? 'bg-err' : pct >= 75 ? 'bg-warn' : 'bg-acc')}
                    style={{ width: `${Math.max(2, pct)}%` }}
                  />
                </span>
              )}
              {mailbox.usedBytes != null ? `${fmtBytes(mailbox.usedBytes)} de ` : 'Cuota: '}
              {fmtBytes(quotaBytes)}
            </span>
          </div>
        </div>
        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            className="press flex h-9 min-w-9 items-center justify-center rounded-lg text-sub hover:bg-surface2 hover:text-txt max-sm:h-11 max-sm:min-w-11"
            title={`Acciones de ${mailbox.email}`}
            aria-label={`Acciones de ${mailbox.email}`}
          >
            <MoreHorizontal size={16} />
          </button>
          <Menu open={menuOpen} onClose={() => setMenuOpen(false)} align="right" className="w-[240px]">
            <MenuItem
              icon={<Link2 size={14} />}
              onClick={() => {
                setMenuOpen(false);
                setupLink.mutate();
              }}
            >
              Crear enlace de configuración
            </MenuItem>
            {canManage && (
              <>
                <MenuItem
                  icon={<KeyRound size={14} />}
                  onClick={() => {
                    setMenuOpen(false);
                    onReset();
                  }}
                >
                  Restablecer contraseña
                </MenuItem>
                <div className="my-1 border-t border-line" />
                <MenuItem
                  danger
                  icon={<Trash2 size={14} />}
                  onClick={() => {
                    setMenuOpen(false);
                    onDelete();
                  }}
                >
                  Eliminar buzón
                </MenuItem>
              </>
            )}
          </Menu>
        </div>
      </div>
      {setupLink.isPending && <Skeleton className="mt-2 h-9 w-full rounded-md" />}
      {linkUrl && (
        <div className="mt-2 rounded-md border border-line bg-surface px-3 py-2">
          <p className="text-xs text-subtle">
            Envía este enlace al titular del buzón para que configure el correo en sus dispositivos. No incluye la contraseña.
          </p>
          <div className="mt-1 flex items-center gap-1">
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-txt">{linkUrl}</span>
            <CopyButton value={linkUrl} title="Copiar enlace" />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Contraseña recién generada. Se muestra una sola vez: al descartarla o cerrar
 * el diálogo ya no se puede recuperar. Desde aquí se puede crear un enlace de
 * configuración que la incluya, para entregarla sin copiarla a mano.
 */
function SecretPanel({ projectId, secret, onDismiss }: { projectId: string; secret: SecretShown; onDismiss: () => void }) {
  const toast = useToast();
  const [url, setUrl] = useState<string | null>(null);
  // Un secreto distinto (otro buzón) no hereda el enlace del anterior.
  useEffect(() => setUrl(null), [secret.mailboxId, secret.password]);

  const setupLink = useMutation({
    mutationFn: () =>
      api.post<{ url: string; hasPassword: boolean }>(`/projects/${projectId}/mail/mailboxes/${secret.mailboxId}/setup-link`, {
        includePassword: true,
        password: secret.password,
      }),
    onSuccess: (res) => setUrl(res.url),
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <div role="status" className="rounded-lg border border-ok/30 bg-ok/[.06] p-3">
      <p className="text-sm font-medium text-txt">
        {secret.reason === 'created' ? 'Buzón creado' : 'Contraseña restablecida'}: <span className="font-mono">{secret.email}</span>
      </p>
      <p className="mt-0.5 text-xs text-sub">Copia la contraseña ahora: no se volverá a mostrar.</p>
      <div className="mt-2 flex items-center gap-1 rounded-md border border-line bg-surface px-3 py-2">
        <span className="min-w-0 flex-1 break-all font-mono text-sm text-txt">{secret.password}</span>
        <CopyButton value={secret.password} title="Copiar contraseña" />
      </div>
      {url ? (
        <div className="mt-2">
          <p className="text-xs text-subtle">
            Enlace de configuración (incluye la contraseña; envíalo solo al titular del buzón):
          </p>
          <div className="mt-1 flex items-center gap-1 rounded-md border border-line bg-surface px-3 py-2">
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-txt">{url}</span>
            <CopyButton value={url} title="Copiar enlace" />
          </div>
        </div>
      ) : null}
      <div className="mt-2.5 flex flex-wrap justify-end gap-2">
        {!url && (
          <Button size="sm" variant="secondary" onClick={() => setupLink.mutate()} loading={setupLink.isPending}>
            <Link2 size={12} /> Crear enlace de configuración
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          Cerrar
        </Button>
      </div>
    </div>
  );
}
