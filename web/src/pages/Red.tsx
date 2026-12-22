import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Network, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../api';
import { mensajeError } from '../components/CorreoSaliente';
import { Button, Chip, ConfirmModal, EmptyState, ErrorState, Field, Modal, PageHeader, Segmented, Skeleton, StatusBadge, useToast } from '../components/ui';
import type { EstadoServidor, Servidor, TipoServidor } from '../plataforma';
import { timeAgo } from '../utils';

const KEY = ['servers'];

const ERRORES: Record<string, string> = {
  validation: 'Revisa los campos: hay datos que no son válidos.',
  invalid_base_url: 'La dirección no es válida. Usa una URL completa que empiece por https://.',
  invalid_token: 'El token no es válido para ese servidor.',
  server_exists: 'Ya hay un servidor registrado con esa dirección.',
  server_not_found: 'El servidor ya no existe.',
  server_local: 'Este servidor no se puede eliminar.',
  server_in_use: 'Este servidor aloja cuentas. Muévelas antes a otro servidor y vuelve a intentarlo.',
  token_required: 'Al cambiar la dirección, es necesario introducir también el token del servidor nuevo.',
};

/** Origen de una dirección (esquema, host y puerto); si no es una URL, el texto tal cual. */
function origen(url: string): string {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return url.trim();
  }
}

const ESTADO: Record<EstadoServidor, { tone: 'ok' | 'err' | 'neutral'; label: string }> = {
  ok: { tone: 'ok', label: 'Correcto' },
  down: { tone: 'err', label: 'Sin respuesta' },
  unknown: { tone: 'neutral', label: 'Sin comprobar' },
};

const TIPO: Record<TipoServidor, string> = { skyway: 'Skyway', mailway: 'Mailway' };

export default function RedPage() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [editor, setEditor] = useState<Servidor | 'nuevo' | null>(null);
  const [borrar, setBorrar] = useState<Servidor | null>(null);

  const lista = useQuery({ queryKey: KEY, queryFn: () => api.get<{ servers: Servidor[] }>('/servers') });

  const comprobar = useMutation({
    mutationFn: (id: string) => api.post<{ server: Servidor }>(`/servers/${id}/check`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
    onError: (e) => toast(mensajeError(e, ERRORES), 'err'),
  });
  const eliminar = useMutation({
    mutationFn: (id: string) => api.del<unknown>(`/servers/${id}`),
    onSuccess: () => {
      setBorrar(null);
      queryClient.invalidateQueries({ queryKey: KEY });
      toast('Servidor eliminado.', 'ok');
    },
    onError: (e) => {
      setBorrar(null);
      toast(mensajeError(e, ERRORES), 'err');
    },
  });

  const servidores = lista.data?.servers ?? [];
  const soloLocal = servidores.length > 0 && servidores.every((s) => s.isLocal);

  return (
    <div className="mx-auto max-w-[960px] space-y-6 px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        eyebrow="Plataforma"
        title="Red de servidores"
        description="Actualmente todo está alojado en este servidor. Si añades otros, aquí podrás consultar su estado y cada cuenta indicará dónde está alojada. Mover una cuenta de un servidor a otro sigue siendo un paso manual."
        actions={
          <Button onClick={() => setEditor('nuevo')}>
            <Plus size={14} /> Añadir servidor
          </Button>
        }
      />

      {lista.isLoading ? (
        <div className="grid gap-3 lg:grid-cols-2">
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : lista.isError ? (
        <ErrorState error={lista.error} onRetry={() => lista.refetch()} retrying={lista.isFetching} />
      ) : (
        <>
          <div className="grid gap-3 lg:grid-cols-2">
            {servidores.map((s) => (
              <TarjetaServidor
                key={s.id}
                s={s}
                comprobando={comprobar.isPending && comprobar.variables === s.id}
                onCheck={() => comprobar.mutate(s.id)}
                onEdit={() => setEditor(s)}
                onDelete={() => setBorrar(s)}
              />
            ))}
          </div>
          {soloLocal && (
            <div className="card">
              <EmptyState
                icon={<Network />}
                title="Solo hay este servidor"
                description="Añade un segundo servidor Skyway o Mailway para supervisar su estado desde aquí y repartir cuentas entre servidores."
                action={
                  <Button onClick={() => setEditor('nuevo')}>
                    <Plus size={14} /> Añadir el primero
                  </Button>
                }
              />
            </div>
          )}
        </>
      )}

      {editor && <EditorServidor key={editor === 'nuevo' ? 'nuevo' : editor.id} servidor={editor === 'nuevo' ? null : editor} onClose={() => setEditor(null)} />}
      <ConfirmModal
        open={!!borrar}
        onClose={() => setBorrar(null)}
        onConfirm={() => borrar && eliminar.mutate(borrar.id)}
        loading={eliminar.isPending}
        title="Eliminar servidor"
        message={
          borrar
            ? `Se dejará de supervisar «${borrar.name}». Si aloja cuentas, no se podrá eliminar: antes es necesario moverlas a otro servidor.`
            : ''
        }
      />
    </div>
  );
}

function TarjetaServidor({
  s,
  comprobando,
  onCheck,
  onEdit,
  onDelete,
}: {
  s: Servidor;
  comprobando: boolean;
  onCheck: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const est = ESTADO[s.status];
  return (
    <article className="card flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold text-txt">{s.name}</h2>
          <p className="mt-0.5 break-all text-xs text-subtle">{s.baseUrl}</p>
        </div>
        <div className="flex items-center gap-1.5">
          {s.isLocal && <Chip size="sm" tone="info">Este servidor</Chip>}
          <Chip size="sm">{TIPO[s.kind]}</Chip>
        </div>
      </div>

      <div aria-live="polite" className="space-y-1">
        <StatusBadge tone={est.tone} label={est.label} />
        <p className="text-xs text-subtle">
          {s.lastCheckedAt ? `Comprobado ${timeAgo(s.lastCheckedAt)}` : 'Todavía no se ha comprobado'}
        </p>
        {s.status === 'down' && s.lastError && <p className="break-words text-xs text-err">{s.lastError}</p>}
      </div>

      <dl className="grid grid-cols-3 gap-2 text-xs">
        <Dato rotulo="Región" valor={s.region || '—'} />
        <Dato rotulo="Versión" valor={s.version || '—'} />
        <Dato rotulo="Cuentas" valor={String(s.accounts)} />
      </dl>
      {s.notes && <p className="break-words text-xs leading-5 text-sub">{s.notes}</p>}

      <div className="mt-auto flex flex-wrap gap-2 border-t border-line pt-3">
        <Button variant="secondary" size="sm" onClick={onCheck} loading={comprobando}>
          {!comprobando && <RefreshCw size={13} />} Comprobar ahora
        </Button>
        {!s.isLocal && (
          <>
            <Button variant="ghost" size="sm" onClick={onEdit}>
              <Pencil size={13} /> Editar
            </Button>
            <Button variant="danger" size="sm" onClick={onDelete}>
              <Trash2 size={13} /> Eliminar
            </Button>
          </>
        )}
      </div>
    </article>
  );
}

function Dato({ rotulo, valor }: { rotulo: string; valor: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-subtle">{rotulo}</dt>
      <dd className="tnum truncate font-medium text-txt" title={valor}>
        {valor}
      </dd>
    </div>
  );
}

function EditorServidor({ servidor, onClose }: { servidor: Servidor | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(servidor?.name ?? '');
  const [kind, setKind] = useState<TipoServidor>(servidor?.kind ?? 'skyway');
  const [baseUrl, setBaseUrl] = useState(servidor?.baseUrl ?? '');
  const [token, setToken] = useState('');
  const [region, setRegion] = useState(servidor?.region ?? '');
  const [notes, setNotes] = useState(servidor?.notes ?? '');
  const [error, setError] = useState<string | null>(null);

  const guardar = useMutation({
    mutationFn: () =>
      servidor
        ? api.patch<unknown>(`/servers/${servidor.id}`, {
            name,
            baseUrl,
            region: region.trim() || null,
            notes: notes.trim() || null,
            ...(token.trim() ? { token } : {}),
          })
        : api.post<unknown>('/servers', { name, kind, baseUrl, token, region: region.trim() || undefined, notes: notes.trim() || undefined }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: KEY });
      toast(servidor ? 'Servidor actualizado.' : 'Servidor añadido.', 'ok');
      onClose();
    },
    onError: (e) => setError(mensajeError(e, ERRORES)),
  });

  const sucio = servidor
    ? name !== servidor.name || baseUrl !== servidor.baseUrl || token !== '' || region !== (servidor.region ?? '') || notes !== (servidor.notes ?? '')
    : name !== '' || baseUrl !== '' || token !== '' || region !== '' || notes !== '';
  // El token guardado nunca viaja a otra dirección: al cambiarla, se pide el del servidor nuevo.
  const cambiaDireccion = servidor !== null && servidor.hasToken && origen(baseUrl) !== origen(servidor.baseUrl);
  const tokenObligatorio = servidor === null || cambiaDireccion;
  const valido = name.trim() !== '' && baseUrl.trim() !== '' && (!tokenObligatorio || token.trim() !== '');

  return (
    <Modal open onClose={onClose} title={servidor ? `Editar ${servidor.name}` : 'Añadir servidor'} dirty={sucio}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          guardar.mutate();
        }}
      >
        <Field label="Nombre">
          <input className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        {!servidor && (
          <Field label="Tipo" group>
            <Segmented<TipoServidor>
              label="Tipo de servidor"
              value={kind}
              onChange={setKind}
              options={[
                { key: 'skyway', label: 'Skyway' },
                { key: 'mailway', label: 'Mailway' },
              ]}
            />
          </Field>
        )}
        <Field label="Dirección" hint="URL completa, con https://">
          <input className="input" type="url" placeholder="https://nodo2.ejemplo.com" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </Field>
        <Field
          label="Token"
          hint={
            !servidor
              ? `Token de ${TIPO[kind]} con acceso de lectura. No se volverá a mostrar.`
              : cambiaDireccion
                ? 'Has cambiado la dirección: introduce el token del servidor nuevo. El actual no se envía a otra dirección.'
                : 'Déjalo vacío para conservar el actual.'
          }
        >
          <input
            className="input font-mono text-xs"
            type="password"
            autoComplete="off"
            required={tokenObligatorio}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Región (opcional)">
            <input className="input" value={region} maxLength={80} onChange={(e) => setRegion(e.target.value)} />
          </Field>
        </div>
        <Field label="Notas (opcional)">
          <textarea className="input min-h-[72px]" value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <p aria-live="polite" role={error ? 'alert' : undefined} className={error ? 'text-xs text-err' : 'sr-only'}>
          {error}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="submit" disabled={!valido} loading={guardar.isPending}>
            {servidor ? 'Guardar' : 'Añadir'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
