import { useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Inbox, KeyRound, Link2, MoreHorizontal, Pause, Play, Plus, Trash2 } from 'lucide-react';
import { api } from '../../api';
import {
  CorreoActivo,
  CorreoBuzon,
  enElLimite,
  errorParteLocal,
  ESTADO_DOMINIO_LABEL,
  mensajeErrorCorreo,
  minusculaInicial,
  ocupacionBuzon,
  usoCorreo,
} from '../../cuenta';
import { cx, fmtBytes, fmtDateTime, fmtMb } from '../../utils';
import { Button, ConfirmModal, EmptyState, Field, Menu, MenuItem, Modal, StatusBadge, useToast } from '../ui';
import { SecretoModal, SecretoMostrado } from './SecretoModal';

interface Props {
  workspaceId: string;
  correo: CorreoActivo;
  onChanged: () => void;
}

/** Barra fina de ocupación del buzón; sin dato, solo la cuota. */
function Ocupacion({ buzon }: { buzon: CorreoBuzon }) {
  const { pct, tono } = ocupacionBuzon(buzon.usedBytes, buzon.quotaMb);
  return (
    <div className="w-full sm:w-36">
      <p className="tnum text-xs text-sub">
        {buzon.usedBytes != null ? `${fmtBytes(buzon.usedBytes)} de ${fmtMb(buzon.quotaMb)}` : `Cuota de ${fmtMb(buzon.quotaMb)}`}
      </p>
      {pct != null && (
        <div className="mt-1 h-1 overflow-hidden rounded-full bg-surface2" aria-hidden>
          <div className={cx('h-full rounded-full', tono === 'err' ? 'bg-err' : tono === 'warn' ? 'bg-warn' : 'bg-sub')} style={{ width: `${Math.max(pct > 0 ? 3 : 0, pct)}%` }} />
        </div>
      )}
    </div>
  );
}

export function BuzonesCorreo({ workspaceId, correo, onChanged }: Props) {
  const toast = useToast();
  const base = `/workspaces/${workspaceId}/mail/mailboxes`;
  const puede = correo.canManage;
  const lleno = enElLimite(correo.usage.mailboxes, correo.limits.maxMailboxes);
  const buzones = useMemo(() => [...correo.mailboxes].sort((a, b) => a.email.localeCompare(b.email, 'es')), [correo.mailboxes]);

  const [menu, setMenu] = useState<string | null>(null);
  const [creando, setCreando] = useState(false);
  const [secreto, setSecreto] = useState<SecretoMostrado | null>(null);
  const [aSuspender, setASuspender] = useState<CorreoBuzon | null>(null);
  const [aEliminar, setAEliminar] = useState<CorreoBuzon | null>(null);
  const [aRenovar, setARenovar] = useState<CorreoBuzon | null>(null);

  const fallo = (err: unknown) => toast(mensajeErrorCorreo(err, 'buzon'), 'err');

  const contrasena = useMutation({
    mutationFn: (b: CorreoBuzon) => api.post<{ password: string }>(`${base}/${encodeURIComponent(b.id)}/password`),
    onSuccess: (r, b) => {
      setARenovar(null);
      setSecreto({
        titulo: 'Nueva contraseña del buzón',
        descripcion: `La contraseña anterior de ${b.email} ha dejado de funcionar. Los dispositivos configurados tendrán que usar la nueva.`,
        filas: [
          { etiqueta: 'Dirección', valor: b.email },
          { etiqueta: 'Contraseña', valor: r.password, secreto: true },
        ],
      });
    },
    onError: fallo,
  });
  const enlace = useMutation({
    mutationFn: (b: CorreoBuzon) => api.post<{ url: string; expiresAt: number }>(`${base}/${encodeURIComponent(b.id)}/setup-link`),
    onSuccess: (r, b) =>
      setSecreto({
        titulo: 'Enlace de configuración',
        descripcion: `Envía este enlace al titular de ${b.email}: desde él podrá configurar el correo en sus dispositivos.`,
        filas: [{ etiqueta: 'Enlace', valor: r.url }],
        nota: r.expiresAt ? `Caduca el ${fmtDateTime(r.expiresAt)}.` : undefined,
        unaVez: false,
      }),
    onError: fallo,
  });
  const estado = useMutation({
    mutationFn: ({ b, accion }: { b: CorreoBuzon; accion: 'suspend' | 'activate' }) => api.post<{ mailbox: CorreoBuzon }>(`${base}/${encodeURIComponent(b.id)}/${accion}`),
    onSuccess: (_r, v) => {
      toast(v.accion === 'suspend' ? `${v.b.email} suspendido` : `${v.b.email} activado`, 'ok');
      setASuspender(null);
      onChanged();
    },
    onError: fallo,
  });
  const eliminar = useMutation({
    mutationFn: (b: CorreoBuzon) => api.del<{ ok: boolean }>(`${base}/${encodeURIComponent(b.id)}`, { confirm: b.email }),
    onSuccess: (_r, b) => {
      toast(`${b.email} eliminado`, 'ok');
      setAEliminar(null);
      onChanged();
    },
    onError: fallo,
  });

  return (
    <section className="card">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Buzones</h2>
          <p className="mt-0.5 text-xs text-subtle tnum">{usoCorreo(correo.usage.mailboxes, correo.limits.maxMailboxes)}</p>
        </div>
        {puede && (
          <Button size="sm" onClick={() => setCreando(true)} disabled={lleno || correo.domains.length === 0} title={lleno ? 'No quedan buzones disponibles' : undefined}>
            <Plus size={13} /> Crear buzón
          </Button>
        )}
      </div>
      {puede && lleno && <p className="border-b border-line px-4 py-2 text-xs text-subtle">No quedan buzones disponibles. Para añadir otro, contrata un buzón adicional o cambia el plan de correo.</p>}

      {buzones.length === 0 ? (
        <EmptyState
          compact
          icon={<Inbox />}
          title="No hay buzones"
          description={
            correo.domains.length === 0
              ? 'Primero es necesario añadir un dominio al cliente de correo.'
              : puede
                ? 'Crea el primer buzón para que la cuenta empiece a recibir correo.'
                : 'Todavía no se ha creado ningún buzón en esta cuenta.'
          }
          action={
            puede && correo.domains.length > 0 && !lleno ? (
              <Button size="sm" onClick={() => setCreando(true)}>
                <Plus size={13} /> Crear buzón
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div>
          <div className="hidden border-b border-line px-4 py-2 text-micro uppercase tracking-wide text-subtle sm:flex">
            <span className="flex-1">Dirección</span>
            <span className="w-24">Estado</span>
            <span className="w-36">Uso</span>
            {puede && <span className="w-9" />}
          </div>
          {buzones.map((b, i) => (
            <div key={b.id} className={cx('flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:flex-nowrap', i > 0 && 'border-t border-line')}>
              <div className="min-w-0 flex-1 basis-[calc(100%-3rem)] sm:basis-auto">
                <p className="break-all text-sm font-medium">{b.email}</p>
                {b.displayName && <p className="truncate text-xs text-subtle">{b.displayName}</p>}
              </div>
              <div className="w-24 shrink-0 max-sm:order-3">
                <StatusBadge tone={b.status === 'active' ? 'ok' : 'err'} label={b.status === 'active' ? 'Activo' : 'Suspendido'} />
              </div>
              <div className="shrink-0 max-sm:order-4 max-sm:flex-1">
                <Ocupacion buzon={b} />
              </div>
              {puede && (
                <div className="relative w-9 shrink-0 max-sm:order-2">
                  <button
                    type="button"
                    onClick={() => setMenu(menu === b.id ? null : b.id)}
                    className="press rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5"
                    aria-label={`Acciones de ${b.email}`}
                    aria-haspopup="menu"
                    aria-expanded={menu === b.id}
                  >
                    <MoreHorizontal size={16} />
                  </button>
                  <Menu open={menu === b.id} onClose={() => setMenu(null)} className="w-[15rem]">
                    <MenuItem icon={<KeyRound size={14} />} onClick={() => { setMenu(null); setARenovar(b); }}>
                      Crear contraseña nueva
                    </MenuItem>
                    <MenuItem icon={<Link2 size={14} />} onClick={() => { setMenu(null); enlace.mutate(b); }}>
                      Obtener enlace de configuración
                    </MenuItem>
                    {b.status === 'active' ? (
                      <MenuItem icon={<Pause size={14} />} onClick={() => { setMenu(null); setASuspender(b); }}>
                        Suspender
                      </MenuItem>
                    ) : (
                      <MenuItem icon={<Play size={14} />} onClick={() => { setMenu(null); estado.mutate({ b, accion: 'activate' }); }}>
                        Activar
                      </MenuItem>
                    )}
                    <MenuItem danger icon={<Trash2 size={14} />} onClick={() => { setMenu(null); setAEliminar(b); }}>
                      Eliminar
                    </MenuItem>
                  </Menu>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {creando && (
        <CrearBuzonModal
          workspaceId={workspaceId}
          correo={correo}
          onClose={() => setCreando(false)}
          onCreated={(s) => {
            setCreando(false);
            setSecreto(s);
            onChanged();
          }}
        />
      )}

      <SecretoModal secreto={secreto} onClose={() => setSecreto(null)} />

      <ConfirmModal
        open={!!aRenovar}
        onClose={() => setARenovar(null)}
        onConfirm={() => aRenovar && contrasena.mutate(aRenovar)}
        title="Crear contraseña nueva"
        message={`Se genera una contraseña nueva para ${aRenovar?.email ?? ''} y la actual deja de funcionar. Los dispositivos configurados con ella tendrán que actualizarla.`}
        confirmLabel="Crear contraseña"
        confirmVariant="primary"
        loading={contrasena.isPending}
      />
      <ConfirmModal
        open={!!aSuspender}
        onClose={() => setASuspender(null)}
        onConfirm={() => aSuspender && estado.mutate({ b: aSuspender, accion: 'suspend' })}
        title="Suspender buzón"
        message={`${aSuspender?.email ?? ''} no podrá iniciar sesión hasta que se active de nuevo. El correo que reciba se sigue guardando.`}
        confirmLabel="Suspender"
        confirmVariant="secondary"
        loading={estado.isPending}
      />
      <ConfirmModal
        open={!!aEliminar}
        onClose={() => setAEliminar(null)}
        onConfirm={() => aEliminar && eliminar.mutate(aEliminar)}
        title="Eliminar buzón"
        message="Se eliminan el buzón y todo su correo. No se puede deshacer."
        confirmLabel="Eliminar buzón"
        typeToConfirm={aEliminar?.email}
        typeToConfirmIgnoreCase
        loading={eliminar.isPending}
      />
    </section>
  );
}

function CrearBuzonModal({
  workspaceId,
  correo,
  onClose,
  onCreated,
}: {
  workspaceId: string;
  correo: CorreoActivo;
  onClose: () => void;
  onCreated: (s: SecretoMostrado) => void;
}) {
  const primero = correo.domains.find((d) => d.status === 'active') ?? correo.domains[0];
  const [domainId, setDomainId] = useState(primero?.id ?? '');
  const [localPart, setLocalPart] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [quota, setQuota] = useState('');
  const [tocado, setTocado] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dominio = correo.domains.find((d) => d.id === domainId);
  const errLocal = errorParteLocal(localPart);
  const quotaMb = quota.trim() === '' ? undefined : Math.round(Number(quota.replace(',', '.')));
  const errQuota = quotaMb !== undefined && (!Number.isFinite(quotaMb) || quotaMb < 64) ? 'La cuota mínima es de 64 MB.' : null;
  const direccion = `${localPart.trim().toLowerCase() || 'nombre'}@${dominio?.domain ?? 'dominio'}`;

  const crear = useMutation({
    mutationFn: () =>
      api.post<{ mailbox: CorreoBuzon; password: string }>(`/workspaces/${workspaceId}/mail/mailboxes`, {
        domainId,
        localPart: localPart.trim().toLowerCase(),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        ...(quotaMb !== undefined ? { quotaMb } : {}),
      }),
    onSuccess: (r) =>
      onCreated({
        titulo: 'Buzón creado',
        descripcion: `Entrega estos datos al titular. También puedes enviarle un enlace de configuración desde el menú del buzón.`,
        filas: [
          { etiqueta: 'Dirección', valor: r.mailbox.email },
          { etiqueta: 'Contraseña', valor: r.password, secreto: true },
        ],
      }),
    onError: (err) => setError(mensajeErrorCorreo(err, 'buzon')),
  });

  const enviar = () => {
    setTocado(true);
    if (errLocal || errQuota || !domainId) return;
    setError(null);
    crear.mutate();
  };

  return (
    <Modal open onClose={onClose} title="Crear buzón" dirty={localPart.trim() !== '' || displayName.trim() !== ''}>
      <form
        className="flex flex-col gap-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          enviar();
        }}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Nombre" error={tocado ? errLocal : null}>
            <input
              className="input"
              value={localPart}
              onChange={(e) => setLocalPart(e.target.value)}
              placeholder="ana"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
            />
          </Field>
          <Field label="Dominio">
            <select className="input" value={domainId} onChange={(e) => setDomainId(e.target.value)}>
              {correo.domains.map((d) => (
                <option key={d.id} value={d.id}>
                  @{d.domain}
                  {d.status !== 'active' ? ` (${minusculaInicial(ESTADO_DOMINIO_LABEL[d.status])})` : ''}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <p className="-mt-1 break-all text-xs text-subtle">
          Dirección: <span className="font-mono text-sub">{direccion}</span>
        </p>
        <Field label="Nombre visible" hint="Opcional. Es el nombre que ven los destinatarios.">
          <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={80} placeholder="Ej.: Ana García" />
        </Field>
        <Field label="Cuota (MB)" hint="Opcional. Si se deja vacío, se aplica la del plan." error={tocado ? errQuota : null}>
          <input className="input tnum" inputMode="numeric" value={quota} onChange={(e) => setQuota(e.target.value)} placeholder="La del plan" />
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
            Crear buzón
          </Button>
        </div>
      </form>
    </Modal>
  );
}
