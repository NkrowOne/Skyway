import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLatched } from '../hooks';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes, Fingerprint, KeyRound, Mail, MoreHorizontal, Pencil, Plus, Shield, Trash2 } from 'lucide-react';
import { api, listarProyectos } from '../api';
import { coincide } from '../busqueda';
import { BarraLista, Buscador, FilaFiltros, SelectorOrden, useBusqueda, useOrden, useParametro } from '../components/listas';
import { Button, Chip, ConfirmModal, EmptyState, ErrorState, Field, Menu, MenuItem, Modal, PageHeader, Skeleton, useToast } from '../components/ui';
import { Columna, ordenarPor } from '../orden';
import { Me, UserRole, UserSummary, Workspace } from '../types';
import { cx, timeAgo } from '../utils';

interface Draft {
  id?: string;
  email: string;
  password: string;
  role: UserRole;
  /** Cuenta de cliente del miembro; null = sin cuenta. Los administradores no llevan. */
  workspaceId: string | null;
  projectIds: string[];
}

const EMPTY: Draft = { email: '', password: '', role: 'member', workspaceId: null, projectIds: [] };

function RoleChip({ role }: { role: UserRole }) {
  if (role === 'admin')
    return (
      <Chip size="sm" tone="info" icon={<Shield size={9} aria-hidden />}>
        administrador
      </Chip>
    );
  if (role === 'owner') return <Chip size="sm" tone="info">propietario</Chip>;
  return <Chip size="sm">miembro</Chip>;
}

const ROL: Record<UserRole, string> = { admin: 'Administrador', owner: 'Propietario', member: 'Miembro' };

const FILTROS_ROL: { key: '' | UserRole; label: string }[] = [
  { key: '', label: 'Todos' },
  { key: 'admin', label: 'Administradores' },
  { key: 'owner', label: 'Propietarios' },
  { key: 'member', label: 'Miembros' },
];

const COLUMNAS: readonly Columna<UserSummary>[] = [
  { clave: 'correo', texto: 'Correo', tipo: 'texto', valor: (u) => u.email },
  { clave: 'cuenta', texto: 'Cuenta', tipo: 'texto', valor: (u) => u.workspaceName },
  { clave: 'alta', texto: 'Alta', tipo: 'fecha', valor: (u) => u.created_at },
];

/** A qué da acceso un usuario: todo, su cuenta o los proyectos que tiene asignados. */
function accesoDe(u: UserSummary, nombreDe: (id: string) => string): string {
  if (u.role === 'admin') return 'Todas las cuentas';
  if (u.role === 'owner') return u.workspaceName ?? 'Su cuenta';
  if (u.projectIds.length === 0) return u.workspaceName ? `${u.workspaceName}: sin proyectos` : 'Sin proyectos';
  const proyectos = u.projectIds.map(nombreDe).join(', ');
  return u.workspaceName ? `${u.workspaceName}: ${proyectos}` : proyectos;
}

/** Las acciones de un usuario en el móvil, en un menú: tres iconos sueltos se llevaban una línea entera. */
function MenuUsuario({ u, acciones }: { u: UserSummary; acciones: { texto: string; icono: React.ReactNode; onClick: () => void; peligro?: boolean }[] }) {
  const [abierto, setAbierto] = useState(false);
  return (
    <div className="relative sm:hidden">
      <button
        type="button"
        onClick={() => setAbierto((v) => !v)}
        className="press rounded-md p-2.5 text-subtle transition-colors hover:bg-surface2 hover:text-txt"
        aria-label={`Acciones de ${u.email}`}
        aria-haspopup="menu"
        aria-expanded={abierto}
      >
        <MoreHorizontal size={16} />
      </button>
      <Menu open={abierto} onClose={() => setAbierto(false)} className="w-[220px]">
        {acciones.map((a) => (
          <MenuItem
            key={a.texto}
            icon={a.icono}
            danger={a.peligro}
            className="py-2.5"
            onClick={() => {
              setAbierto(false);
              a.onClick();
            }}
          >
            {a.texto}
          </MenuItem>
        ))}
      </Menu>
    </div>
  );
}

export default function UsersPage() {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const users = useQuery({ queryKey: ['users'], queryFn: () => api.get<{ users: UserSummary[] }>('/users') });
  const projects = useQuery({ queryKey: ['projects'], queryFn: listarProyectos });
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: () => api.get<{ workspaces: Workspace[] }>('/workspaces') });

  const [draft, setDraft] = useState<Draft | null>(null);
  const [toDelete, setToDelete] = useState<UserSummary | null>(null);
  const toDeleteShown = useLatched(toDelete);
  const isEdit = !!draft?.id;

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['users'] });

  const save = useMutation({
    mutationFn: async () => {
      const d = draft!;
      // La cuenta viaja solo para miembros: un administrador no lleva ninguna y
      // un propietario se gestiona desde su cuenta.
      const cuenta = d.role === 'member' ? { workspaceId: d.workspaceId } : {};
      if (d.id) {
        return api.patch(`/users/${d.id}`, {
          role: d.role,
          ...cuenta,
          projectIds: d.role === 'member' ? d.projectIds : [],
          ...(d.password ? { password: d.password } : {}),
        });
      }
      return api.post('/users', {
        email: d.email.trim(),
        password: d.password,
        role: d.role,
        ...cuenta,
        projectIds: d.role === 'member' ? d.projectIds : [],
      });
    },
    onSuccess: () => {
      toast(isEdit ? 'Usuario actualizado' : 'Usuario creado', 'ok');
      setDraft(null);
      invalidate();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/users/${id}`),
    onSuccess: () => {
      toast('Usuario eliminado', 'ok');
      setToDelete(null);
      invalidate();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Solo para usuarios de cliente: el servidor rechaza al administrador.
  const [enviandoA, setEnviandoA] = useState<string | null>(null);
  const sendLink = useMutation({
    mutationFn: (u: UserSummary) => api.post<{ ok: boolean; sent: boolean }>(`/users/${u.id}/password-link`),
    onMutate: (u) => setEnviandoA(u.id),
    onSuccess: (r, u) => {
      if (r.sent) toast(`Se ha enviado el enlace a ${u.email}`, 'ok');
      else
        toast('No se ha enviado: el correo no está configurado.', 'info', {
          action: { label: 'Configurar correo', onClick: () => navigate('/settings#correo') },
          persist: true,
        });
    },
    onError: (err: Error) => toast(err.message, 'err'),
    onSettled: () => setEnviandoA(null),
  });

  const projectName = (id: string) => projects.data?.projects.find((p) => p.id === id)?.name ?? id;
  const toggleProject = (id: string) =>
    setDraft((d) =>
      d ? { ...d, projectIds: d.projectIds.includes(id) ? d.projectIds.filter((p) => p !== id) : [...d.projectIds, id] } : d,
    );
  // Cambiar de cuenta descarta las asignaciones: pertenecen a la cuenta anterior.
  const changeWorkspace = (workspaceId: string | null) =>
    setDraft((d) => (d && d.workspaceId !== workspaceId ? { ...d, workspaceId, projectIds: [] } : d));
  // Con cuenta, solo sus proyectos; sin cuenta (usuarios antiguos), todos.
  const assignableProjects = useMemo(() => {
    const all = projects.data?.projects ?? [];
    return draft?.workspaceId ? all.filter((p) => p.workspace_id === draft.workspaceId) : all;
  }, [projects.data?.projects, draft?.workspaceId]);
  const workspaceList = useMemo(
    () => [...(workspaces.data?.workspaces ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'es')),
    [workspaces.data?.workspaces],
  );

  const [pedido, setRol] = useParametro('rol');
  const rol = FILTROS_ROL.find((f) => f.key === pedido)?.key ?? '';
  const [texto, setTexto] = useBusqueda();
  const [orden, setOrden] = useOrden(COLUMNAS, 'correo');
  const todos = users.data?.users;
  const buscados = useMemo(() => (todos ?? []).filter((u) => coincide([u.email, u.workspaceName], texto)), [todos, texto]);
  // Primero por correo: así quien empata en otra columna queda en orden alfabético.
  const list = useMemo(
    () => ordenarPor(buscados.filter((u) => !rol || u.role === rol).sort((a, b) => a.email.localeCompare(b.email, 'es')), orden),
    [buscados, rol, orden],
  );

  return (
    <div className="mx-auto flex max-w-[880px] flex-col gap-5 px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        title="Usuarios"
        actions={
          <Button onClick={() => setDraft({ ...EMPTY })}>
            <Plus size={14} /> Nuevo usuario
          </Button>
        }
      />

      <div className="card">
        {/* Excluyentes: error, carga, vacío o lista. Antes el error y el «vacío»
            podían pintarse a la vez. */}
        {users.isError ? (
          <ErrorState
            compact
            title="No se han podido cargar los usuarios"
            error={users.error}
            onRetry={() => users.refetch()}
            retrying={users.isFetching}
          />
        ) : users.isLoading ? (
          <div className="flex flex-col gap-3 p-4" aria-busy>
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : !todos?.length ? (
          <EmptyState
            compact
            title="Todavía no hay usuarios"
            action={<Button size="sm" onClick={() => setDraft({ ...EMPTY })}><Plus size={13} /> Nuevo usuario</Button>}
          />
        ) : (
          <>
            <BarraLista
              className="border-b border-line px-4 py-3"
              filtros={
                <FilaFiltros etiqueta="Filtrar por rol">
                  {FILTROS_ROL.map((f) => (
                    <Chip key={f.key || 'todos'} active={rol === f.key} onClick={() => setRol(f.key)}>
                      {f.label} <span className="tnum text-subtle">{f.key ? buscados.filter((u) => u.role === f.key).length : buscados.length}</span>
                    </Chip>
                  ))}
                </FilaFiltros>
              }
            >
              <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar usuarios" marcador="Correo o cuenta" />
              <SelectorOrden orden={orden} onChange={setOrden} />
            </BarraLista>
            {list.length === 0 && (
              <EmptyState
                compact
                title="Ningún usuario coincide"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setTexto('');
                      setRol('');
                    }}
                  >
                    Restablecer filtros
                  </Button>
                }
              />
            )}
            <ul className="divide-y divide-line">
              {list.map((u) => {
                const yo = u.id === me.data?.user?.id;
                const conEnlace = u.role !== 'admin' && !yo;
                const editar = () => setDraft({ id: u.id, email: u.email, password: '', role: u.role, workspaceId: u.workspaceId ?? null, projectIds: u.projectIds });
                return (
                  <li key={u.id} className="flex items-center gap-2 px-4 py-2.5 sm:gap-3 sm:py-3.5">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="min-w-0 break-words text-sm font-medium [overflow-wrap:anywhere]">{u.email}</span>
                        <span className="inline-flex max-sm:hidden">
                          <RoleChip role={u.role} />
                        </span>
                        {yo && <Chip size="sm">tú</Chip>}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-subtle">
                        <span className="flex min-w-0 items-center gap-1">
                          <Boxes size={11} className="shrink-0 max-sm:hidden" aria-hidden />
                          <span className="min-w-0">
                            <span className="sm:hidden">{ROL[u.role]} · </span>
                            {accesoDe(u, projectName)}
                          </span>
                        </span>
                        <span className="flex items-center gap-1 max-sm:hidden">
                          <Fingerprint size={11} aria-hidden /> {u.passkeys} passkey{u.passkeys === 1 ? '' : 's'}
                        </span>
                        <span className="flex items-center gap-1 max-sm:hidden">
                          <KeyRound size={11} aria-hidden /> {u.tokens} token{u.tokens === 1 ? '' : 's'}
                        </span>
                        <span className="max-sm:hidden">alta {timeAgo(u.created_at)}</span>
                      </div>
                    </div>
                    <MenuUsuario
                      u={u}
                      acciones={[
                        { texto: 'Editar', icono: <Pencil size={14} />, onClick: editar },
                        ...(conEnlace ? [{ texto: 'Enviar enlace de contraseña', icono: <Mail size={14} />, onClick: () => sendLink.mutate(u) }] : []),
                        ...(yo ? [] : [{ texto: 'Eliminar', icono: <Trash2 size={14} />, onClick: () => setToDelete(u), peligro: true }]),
                      ]}
                    />
                    <div className="flex shrink-0 items-center gap-1 max-sm:hidden">
                      {conEnlace && (
                        <button
                          onClick={() => sendLink.mutate(u)}
                          disabled={enviandoA === u.id}
                          className="rounded-md p-1.5 text-subtle transition-colors hover:bg-surface2 hover:text-txt disabled:opacity-50"
                          title="Enviar enlace para crear contraseña"
                          aria-label={`Enviar enlace para crear contraseña a ${u.email}`}
                        >
                          <Mail size={14} />
                        </button>
                      )}
                      <button
                        onClick={editar}
                        className="rounded-md p-1.5 text-subtle transition-colors hover:bg-surface2 hover:text-txt"
                        title="Editar usuario"
                        aria-label={`Editar ${u.email}`}
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        onClick={() => setToDelete(u)}
                        disabled={yo}
                        className="rounded-md p-1.5 text-subtle transition-colors hover:bg-err/[.12] hover:text-err disabled:opacity-30"
                        title={yo ? 'No es posible eliminar tu propio usuario' : 'Eliminar usuario'}
                        aria-label={`Eliminar ${u.email}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>

      <Modal open={!!draft} onClose={() => setDraft(null)} title={isEdit ? `Editar ${draft?.email}` : 'Nuevo usuario'}>
        {draft && (
          <div className="flex flex-col gap-3.5">
            {!isEdit && (
              <Field label="Correo electrónico">
                <input
                  className="input"
                  type="email"
                  autoComplete="email"
                  autoCapitalize="none"
                  value={draft.email}
                  onChange={(e) => setDraft({ ...draft, email: e.target.value })}
                  autoFocus
                />
              </Field>
            )}
            <Field
              label={isEdit ? 'Nueva contraseña' : 'Contraseña'}
              hint={isEdit ? 'Si se deja vacío, la contraseña no cambia' : 'Mínimo 8 caracteres; se recomienda que el usuario la cambie al iniciar sesión'}
            >
              <input
                className="input"
                type="password"
                value={draft.password}
                onChange={(e) => setDraft({ ...draft, password: e.target.value })}
              />
            </Field>
            <Field label="Rol" group>
              <div className="grid grid-cols-2 gap-2">
                {(['member', 'admin'] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => setDraft({ ...draft, role: r })}
                    disabled={isEdit && draft.id === me.data?.user?.id}
                    className={cx(
                      'rounded-lg border px-3 py-2.5 text-left transition-colors disabled:opacity-50',
                      draft.role === r ? 'border-acc bg-acc/[.10]' : 'border-line bg-bg hover:border-subtle',
                    )}
                  >
                    <p className="text-sm font-semibold">{r === 'admin' ? 'Administrador' : 'Miembro'}</p>
                    <p className="mt-0.5 text-xs leading-snug text-subtle">
                      {r === 'admin' ? 'Control total: servidor, usuarios y todas las cuentas' : 'Solo los proyectos que se le asignen'}
                    </p>
                  </button>
                ))}
              </div>
            </Field>
            {draft.role === 'member' && (
              <Field
                label="Cuenta de cliente"
                hint={
                  isEdit && draft.workspaceId !== (todos?.find((u) => u.id === draft.id)?.workspaceId ?? null)
                    ? 'Al cambiar de cuenta se retiran los proyectos asignados; selecciona los de la cuenta nueva.'
                    : 'Los proyectos disponibles son los de la cuenta seleccionada.'
                }
              >
                <select
                  className="input"
                  value={draft.workspaceId ?? ''}
                  onChange={(e) => changeWorkspace(e.target.value || null)}
                  disabled={workspaces.isLoading}
                >
                  <option value="">Sin cuenta</option>
                  {workspaceList.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {draft.role === 'member' && (
              <Field
                label="Proyectos con acceso"
                hint={
                  assignableProjects.length
                    ? undefined
                    : draft.workspaceId
                      ? 'La cuenta seleccionada todavía no tiene proyectos'
                      : 'Todavía no hay proyectos creados'
                }
                group
              >
                <div className="flex max-h-44 flex-col gap-1 overflow-y-auto rounded-lg border border-line bg-bg p-2">
                  {assignableProjects.map((p) => (
                    <label key={p.id} className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-surface2">
                      <input
                        type="checkbox"
                        checked={draft.projectIds.includes(p.id)}
                        onChange={() => toggleProject(p.id)}
                        className="h-4 w-4 shrink-0 accent-acc"
                      />
                      <span className="min-w-0 flex-1 truncate text-sm">{p.name}</span>
                      {!draft.workspaceId && p.client && <span className="shrink-0 text-xs text-subtle">{p.client}</span>}
                    </label>
                  ))}
                </div>
              </Field>
            )}
            <div className="mt-1.5 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setDraft(null)}>
                Cancelar
              </Button>
              <Button
                onClick={() => save.mutate()}
                loading={save.isPending}
                disabled={isEdit ? false : !draft.email.trim() || draft.password.length < 8}
              >
                {isEdit ? 'Guardar cambios' : 'Crear usuario'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => toDelete && remove.mutate(toDelete.id)}
        title="Eliminar usuario"
        message={`«${toDeleteShown?.email ?? ''}» perderá el acceso de inmediato y sus passkeys y tokens se revocarán. Sus proyectos y servicios no se modifican.`}
        loading={remove.isPending}
      />
    </div>
  );
}
