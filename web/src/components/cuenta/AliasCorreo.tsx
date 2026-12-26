import { useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowRight, Forward, Plus, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { CorreoActivo, CorreoAlias, enElLimite, errorParteLocal, leerDestinos, mensajeErrorCorreo, usoCorreo } from '../../cuenta';
import { cx } from '../../utils';
import { Button, ConfirmModal, EmptyState, Field, Modal, useToast } from '../ui';

const MAX_DESTINOS = 20;

/** Alias de la cuenta: una dirección que reenvía a uno o varios destinos. */
export function AliasCorreo({ workspaceId, correo, onChanged }: { workspaceId: string; correo: CorreoActivo; onChanged: () => void }) {
  const toast = useToast();
  const puede = correo.canManage;
  const lleno = enElLimite(correo.usage.aliases, correo.limits.maxAliases);
  const [creando, setCreando] = useState(false);
  const [aEliminar, setAEliminar] = useState<CorreoAlias | null>(null);
  const alias = useMemo(() => [...correo.aliases].sort((a, b) => a.address.localeCompare(b.address, 'es')), [correo.aliases]);

  const eliminar = useMutation({
    mutationFn: (a: CorreoAlias) => api.del<{ ok: boolean }>(`/workspaces/${workspaceId}/mail/aliases/${encodeURIComponent(a.id)}`),
    onSuccess: (_r, a) => {
      toast(`Alias ${a.address} eliminado`, 'ok');
      setAEliminar(null);
      onChanged();
    },
    onError: (err) => toast(mensajeErrorCorreo(err, 'alias'), 'err'),
  });

  return (
    <section className="card">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Alias</h2>
          <p className="mt-0.5 text-xs text-subtle tnum">{usoCorreo(correo.usage.aliases, correo.limits.maxAliases)}</p>
        </div>
        {puede && (
          <Button size="sm" variant="secondary" onClick={() => setCreando(true)} disabled={lleno || correo.domains.length === 0} title={lleno ? 'El plan no admite más alias' : undefined}>
            <Plus size={13} /> Crear alias
          </Button>
        )}
      </div>
      {alias.length === 0 ? (
        <EmptyState
          compact
          icon={<Forward />}
          title="No hay alias"
          description={puede ? 'Un alias reenvía el correo de una dirección (por ejemplo, info@) a uno o varios buzones.' : 'Todavía no se ha creado ningún alias en esta cuenta.'}
        />
      ) : (
        alias.map((a, i) => (
          <div key={a.id} className={cx('flex items-start gap-3 px-4 py-3', i > 0 && 'border-t border-line')}>
            <div className="min-w-0 flex-1">
              <p className="break-all text-sm font-medium">{a.address}</p>
              <p className="mt-0.5 flex min-w-0 items-start gap-1.5 text-xs text-subtle">
                <ArrowRight size={12} className="mt-0.5 shrink-0" aria-hidden />
                <span className="break-all">{a.destinations.length ? a.destinations.join(', ') : 'Sin destinos'}</span>
              </p>
            </div>
            {puede && (
              <button
                type="button"
                onClick={() => setAEliminar(a)}
                className="press shrink-0 rounded-md p-1.5 text-subtle hover:bg-err/[.12] hover:text-err max-sm:p-2.5"
                title="Eliminar alias"
                aria-label={`Eliminar el alias ${a.address}`}
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        ))
      )}

      {creando && (
        <CrearAliasModal
          workspaceId={workspaceId}
          correo={correo}
          onClose={() => setCreando(false)}
          onCreated={() => {
            setCreando(false);
            onChanged();
          }}
        />
      )}
      <ConfirmModal
        open={!!aEliminar}
        onClose={() => setAEliminar(null)}
        onConfirm={() => aEliminar && eliminar.mutate(aEliminar)}
        title="Eliminar alias"
        message={`${aEliminar?.address ?? ''} deja de recibir correo. Los buzones de destino no se modifican.`}
        confirmLabel="Eliminar alias"
        loading={eliminar.isPending}
      />
    </section>
  );
}

function CrearAliasModal({ workspaceId, correo, onClose, onCreated }: { workspaceId: string; correo: CorreoActivo; onClose: () => void; onCreated: () => void }) {
  const toast = useToast();
  const primero = correo.domains.find((d) => d.status === 'active') ?? correo.domains[0];
  const [domainId, setDomainId] = useState(primero?.id ?? '');
  const [localPart, setLocalPart] = useState('');
  const [destinos, setDestinos] = useState('');
  const [tocado, setTocado] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dominio = correo.domains.find((d) => d.id === domainId);
  const errLocal = errorParteLocal(localPart);
  const { validos, invalidos } = leerDestinos(destinos);
  const errDestinos =
    invalidos.length > 0
      ? `No son direcciones válidas: ${invalidos.slice(0, 3).join(', ')}${invalidos.length > 3 ? '…' : ''}`
      : validos.length === 0
        ? 'Añade al menos un destino.'
        : validos.length > MAX_DESTINOS
          ? `Un alias admite como máximo ${MAX_DESTINOS} destinos.`
          : null;

  const crear = useMutation({
    mutationFn: () => api.post<{ alias: CorreoAlias }>(`/workspaces/${workspaceId}/mail/aliases`, { domainId, localPart: localPart.trim().toLowerCase(), destinations: validos }),
    onSuccess: (r) => {
      toast(`Alias ${r.alias.address} creado`, 'ok');
      onCreated();
    },
    onError: (err) => setError(mensajeErrorCorreo(err, 'alias')),
  });

  return (
    <Modal open onClose={onClose} title="Crear alias" dirty={localPart.trim() !== '' || destinos.trim() !== ''}>
      <form
        className="flex flex-col gap-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          setTocado(true);
          if (errLocal || errDestinos || !domainId) return;
          setError(null);
          crear.mutate();
        }}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Nombre" error={tocado ? errLocal : null}>
            <input className="input" value={localPart} onChange={(e) => setLocalPart(e.target.value)} placeholder="info" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus />
          </Field>
          <Field label="Dominio">
            <select className="input" value={domainId} onChange={(e) => setDomainId(e.target.value)}>
              {correo.domains.map((d) => (
                <option key={d.id} value={d.id}>
                  @{d.domain}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <p className="-mt-1 break-all text-xs text-subtle">
          Dirección:{' '}
          <span className="font-mono text-sub">
            {localPart.trim().toLowerCase() || 'nombre'}@{dominio?.domain ?? 'dominio'}
          </span>
        </p>
        <Field label="Destinos" hint={`Una dirección por línea, hasta ${MAX_DESTINOS}. Pueden ser buzones de la cuenta o direcciones externas.`} error={tocado ? errDestinos : null}>
          <textarea
            className="input min-h-[6rem] py-2 font-mono text-sm"
            value={destinos}
            onChange={(e) => setDestinos(e.target.value)}
            placeholder={correo.mailboxes[0]?.email ?? 'ana@empresa.com'}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </Field>
        {error && (
          <p role="alert" className="rounded-lg border border-err/30 bg-err/[.08] px-3 py-2 text-xs text-err">
            {error}
          </p>
        )}
        <div className="mt-1 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="submit" loading={crear.isPending}>
            Crear alias
          </Button>
        </div>
      </form>
    </Modal>
  );
}
