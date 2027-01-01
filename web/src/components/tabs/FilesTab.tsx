import { useRef, useState } from 'react';
import { useLatched } from '../../hooks';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronRight,
  Download,
  Eye,
  File as FileIcon,
  Folder,
  FolderPlus,
  FolderOpen,
  HardDrive,
  Link2,
  RefreshCw,
  Trash2,
  TriangleAlert,
  Upload,
} from 'lucide-react';
import { api } from '../../api';
import { DirListing, FileEntry } from '../../types';
import { cx, fmtBytes } from '../../utils';
import { Button, ConfirmModal, EmptyState, Field, Modal, Skeleton, useToast } from '../ui';
import { VisorImagenes } from '../VisorImagenes';
import { pareceImagen } from '../../visor';

/** Une un directorio y un nombre en una ruta absoluta POSIX. */
function joinPath(dir: string, name: string): string {
  if (dir === '/') return `/${name}`;
  return `${dir.replace(/\/$/, '')}/${name}`;
}

function parentPath(dir: string): string {
  if (dir === '/' || !dir.includes('/')) return '/';
  const trimmed = dir.replace(/\/$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx <= 0 ? '/' : trimmed.slice(0, idx);
}

/** Segmentos de la ruta para las migas de pan. */
function crumbs(dir: string): { label: string; path: string }[] {
  const out: { label: string; path: string }[] = [{ label: '/', path: '/' }];
  let acc = '';
  for (const seg of dir.split('/').filter(Boolean)) {
    acc += `/${seg}`;
    out.push({ label: seg, path: acc });
  }
  return out;
}

/**
 * Carpetas primero y luego por nombre, como cualquier explorador. El servidor
 * devuelve el orden de `ls`, que mezcla ambos y ordena por byte (las
 * mayúsculas antes que las minúsculas).
 */
function sortEntries(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort((a, b) => {
    const aDir = a.type === 'dir' ? 0 : 1;
    const bDir = b.type === 'dir' ? 0 : 1;
    return aDir - bDir || a.name.localeCompare(b.name, 'es');
  });
}

export default function FilesTab({ serviceId }: { serviceId: string }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [dir, setDir] = useState('/');
  const [deleting, setDeleting] = useState<FileEntry | null>(null);
  const deletingShown = useLatched(deleting);
  const [uploading, setUploading] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [folderName, setFolderName] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const [viendo, setViendo] = useState<number | null>(null);

  const listing = useQuery({
    queryKey: ['files', serviceId, dir],
    queryFn: () => api.get<{ listing: DirListing }>(`/services/${serviceId}/files?path=${encodeURIComponent(dir)}`),
    retry: false,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['files', serviceId, dir] });

  const mkdir = useMutation({
    mutationFn: (path: string) => api.post(`/services/${serviceId}/files/mkdir`, { path }),
    onSuccess: () => {
      toast('Carpeta creada.', 'ok');
      setFolderOpen(false);
      setFolderName('');
      invalidate();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const del = useMutation({
    mutationFn: (entry: FileEntry) =>
      api.post(`/services/${serviceId}/files/delete`, {
        path: joinPath(dir, entry.name),
        recursive: entry.type === 'dir',
      }),
    onSuccess: () => {
      toast('Elemento eliminado.', 'ok');
      setDeleting(null);
      invalidate();
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      setDeleting(null);
    },
  });

  const download = async (entry: FileEntry) => {
    try {
      const res = await fetch(
        `/api/services/${serviceId}/files/download?path=${encodeURIComponent(joinPath(dir, entry.name))}`,
        { credentials: 'same-origin' },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `Error ${res.status}`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = entry.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      toast((err as Error).message, 'err');
    }
  };

  const onUpload = async (file: File) => {
    setUploading(true);
    try {
      const res = await fetch(
        `/api/services/${serviceId}/files/upload?path=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `Error ${res.status}`);
      }
      toast(`Archivo subido: ${file.name}`, 'ok');
      invalidate();
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const submitFolder = (e: React.FormEvent) => {
    e.preventDefault();
    const name = folderName.trim();
    if (!name || mkdir.isPending) return;
    mkdir.mutate(joinPath(dir, name));
  };

  const entries = sortEntries(listing.data?.listing.entries ?? []);
  const imagenes = entries
    .filter((e) => e.type === 'file' && pareceImagen(e.name))
    .map((e) => ({ nombre: e.name, bytes: e.size, url: `/api/services/${serviceId}/files/download?path=${encodeURIComponent(joinPath(dir, e.name))}` }));

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4 sm:px-5">
      {/* Migas de pan + acciones */}
      <div className="shrink-0 flex flex-wrap items-center gap-1.5 text-xs">
        <HardDrive size={13} className="shrink-0 text-subtle" />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5 font-mono text-xs">
          {crumbs(dir).map((c, i, arr) => (
            <span key={c.path} className="flex items-center gap-0.5">
              <button
                onClick={() => setDir(c.path)}
                className={cx(
                  // `truncate` recorta el área extra de `.tap`, así que aquí el alto se gana con relleno.
                  'max-w-[10rem] truncate rounded px-1 py-0.5 transition-colors hover:bg-surface2 hover:text-txt max-sm:min-w-10 max-sm:py-[0.8125rem]',
                  i === arr.length - 1 ? 'text-txt' : 'text-sub',
                )}
              >
                {c.label}
              </button>
              {i < arr.length - 1 && <ChevronRight size={11} className="text-subtle" />}
            </span>
          ))}
        </div>
        <button
          onClick={() => listing.refetch()}
          className="press rounded-md p-1 text-subtle transition-colors hover:bg-surface2 hover:text-txt max-sm:p-2.5"
          title="Recargar"
          aria-label="Recargar el listado"
        >
          <RefreshCw size={12} className={cx(listing.isFetching && 'animate-spin')} />
        </button>
      </div>

      <div className="shrink-0 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" onClick={() => fileInput.current?.click()} loading={uploading}>
          <Upload size={13} /> Subir
        </Button>
        <Button size="sm" variant="secondary" onClick={() => setFolderOpen(true)} loading={mkdir.isPending}>
          <FolderPlus size={13} /> Nueva carpeta
        </Button>
        <input
          ref={fileInput}
          type="file"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onUpload(file);
          }}
        />
      </div>

      {/* Listado */}
      {listing.isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-9 w-full rounded-lg" />
          ))}
        </div>
      ) : listing.isError ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-warn/30 bg-warn/[.08] px-4 py-3 text-sm text-warn">
          <TriangleAlert size={16} className="mt-px shrink-0" />
          <div>
            <p className="font-medium">No se ha podido abrir el explorador de archivos</p>
            <p className="mt-0.5 text-xs text-sub">{(listing.error as Error).message}</p>
            <Button size="sm" variant="secondary" className="mt-2.5" onClick={() => listing.refetch()}>
              <RefreshCw size={12} /> Reintentar
            </Button>
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-line">
          {dir !== '/' && (
            <button
              onClick={() => setDir(parentPath(dir))}
              className="flex w-full items-center gap-2 border-b border-line/60 px-3 py-2 text-left text-xs text-sub transition-colors hover:bg-surface2"
            >
              <Folder size={14} className="text-subtle" />
              <span className="font-mono">..</span>
            </button>
          )}
          {entries.length > 0 && (
            <div className="flex items-center gap-2 border-b border-line bg-surface2/50 px-3 py-1.5 eyebrow text-subtle max-sm:hidden">
              <span className="min-w-0 flex-1">Nombre</span>
              <span className="shrink-0">Permisos</span>
              <span className="w-16 shrink-0 text-right">Tamaño</span>
              {/* Reserva el hueco de los botones de acción para que los rótulos
                  caigan sobre su columna. */}
              <span aria-hidden className="w-[4.75rem] shrink-0" />
            </div>
          )}
          {entries.length === 0 ? (
            <EmptyState compact icon={<FolderOpen />} title="No hay archivos en esta carpeta" />
          ) : (
            entries.map((entry) => (
              <div
                key={entry.name}
                // En el móvil, el nombre va en su línea: con los botones al lado no le queda sitio.
                className="group flex items-center gap-2 border-b border-line/60 px-3 py-2 text-xs last:border-b-0 hover:bg-surface2 max-sm:flex-wrap"
              >
                {entry.type === 'dir' ? (
                  <button
                    onClick={() => setDir(joinPath(dir, entry.name))}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left max-sm:basis-full"
                  >
                    <Folder size={14} className="shrink-0 text-acc-soft" />
                    <span className="truncate font-mono text-sub group-hover:text-txt">{entry.name}</span>
                  </button>
                ) : (
                  <div className="flex min-w-0 flex-1 items-center gap-2 max-sm:basis-full">
                    {entry.type === 'symlink' ? (
                      <Link2 size={14} className="shrink-0 text-subtle" />
                    ) : (
                      <FileIcon size={14} className="shrink-0 text-subtle" />
                    )}
                    <span className="truncate font-mono text-sub" title={entry.target ? `→ ${entry.target}` : undefined}>
                      {entry.name}
                      {entry.target && <span className="text-subtle"> → {entry.target}</span>}
                    </span>
                  </div>
                )}
                <span className="tnum shrink-0 text-micro text-subtle max-sm:pl-[1.375rem]">{entry.perms}</span>
                {/* La celda existe en todas las filas para que las columnas no bailen. */}
                <span className="tnum w-16 shrink-0 text-right text-micro text-subtle">{entry.type === 'file' && fmtBytes(entry.size)}</span>
                <div className="flex shrink-0 items-center justify-end gap-0.5 max-sm:ml-auto max-sm:gap-1.5 sm:w-[4.75rem]">
                  {entry.type === 'file' && pareceImagen(entry.name) && (
                    <button
                      onClick={() => setViendo(imagenes.findIndex((i) => i.nombre === entry.name))}
                      className="rounded-md p-1 text-subtle transition-colors hover:bg-bg hover:text-txt max-sm:p-2.5"
                      title="Ver"
                      aria-label={`Ver ${entry.name}`}
                    >
                      <Eye size={13} />
                    </button>
                  )}
                  {entry.type === 'file' && (
                    <button
                      onClick={() => download(entry)}
                      className="rounded-md p-1 text-subtle transition-colors hover:bg-bg hover:text-txt max-sm:p-2.5"
                      title="Descargar"
                      aria-label={`Descargar ${entry.name}`}
                    >
                      <Download size={13} />
                    </button>
                  )}
                  {entry.type !== 'symlink' && (
                    <button
                      onClick={() => setDeleting(entry)}
                      className="rounded-md p-1 text-subtle transition-colors hover:bg-err/10 hover:text-err max-sm:p-2.5"
                      title="Eliminar"
                      aria-label={`Eliminar ${entry.name}`}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      <p className="text-xs leading-relaxed text-subtle">
        Subidas hasta 100 MB · descargas hasta 50 MB. Cada cambio queda en el registro de actividad.
      </p>

      {/* Un diálogo propio y no window.prompt: este no se puede estilar, en
          móvil sale como alerta del sistema y algunos navegadores lo bloquean. */}
      <Modal
        open={folderOpen}
        onClose={() => {
          setFolderOpen(false);
          setFolderName('');
        }}
        title="Nueva carpeta"
      >
        <form onSubmit={submitFolder} className="flex flex-col gap-4">
          <Field label="Nombre" hint={`Se creará en ${dir}`}>
            <input
              className="input font-mono sm:text-xs"
              value={folderName}
              onChange={(e) => setFolderName(e.target.value)}
              placeholder="uploads"
              autoFocus
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setFolderOpen(false);
                setFolderName('');
              }}
            >
              Cancelar
            </Button>
            <Button type="submit" loading={mkdir.isPending} disabled={!folderName.trim()}>
              Crear carpeta
            </Button>
          </div>
        </form>
      </Modal>

      {viendo !== null && <VisorImagenes imagenes={imagenes} indice={viendo} onIndice={setViendo} onClose={() => setViendo(null)} />}

      <ConfirmModal
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && del.mutate(deleting)}
        loading={del.isPending}
        title={`Eliminar ${deletingShown?.type === 'dir' ? 'carpeta' : 'archivo'}`}
        message={
          deletingShown?.type === 'dir'
            ? `Se eliminará la carpeta «${deletingShown.name}» y todo su contenido dentro del contenedor. Esta acción no se puede deshacer.`
            : `Se eliminará «${deletingShown?.name ?? ''}» dentro del contenedor. Esta acción no se puede deshacer.`
        }
      />
    </div>
  );
}
