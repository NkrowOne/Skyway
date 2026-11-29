import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  ChevronRight,
  Download,
  ExternalLink,
  File as FileIcon,
  FileCode2,
  Folder,
  FolderOpen,
  Globe,
  Loader2,
  Pencil,
  RefreshCw,
  Rocket,
  SquarePen,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { api } from '../../api';
import { useLatched } from '../../hooks';
import { Deployment, Service, SiteState } from '../../types';
import { cx, fmtBytes } from '../../utils';
import {
  ArchivoParaSubir,
  esEditable,
  esUnZip,
  guardarTexto,
  leerTexto,
  ProgresoSubida,
  quitarCarpetaComun,
  subirArchivos,
  subirZip,
} from '../../webEstatica';
import AccesoWeb from '../web-estatica/AccesoWeb';
import OpcionesWeb from '../web-estatica/OpcionesWeb';
import ZonaSubida from '../web-estatica/ZonaSubida';
import { Button, ConfirmModal, EmptyState, ErrorState, Field, Modal, Skeleton, useToast } from '../ui';

interface Fila {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  /** Archivos que contiene (solo carpetas). */
  count: number;
}

/** Hijos directos de `dir` (carpetas primero), a partir del listado plano de la web. */
function filasDe(site: SiteState, dir: string): Fila[] {
  const prefijo = dir ? `${dir}/` : '';
  const carpetas = new Map<string, Fila>();
  const archivos: Fila[] = [];
  const carpeta = (nombre: string) => {
    let fila = carpetas.get(nombre);
    if (!fila) {
      fila = { name: nombre, path: `${prefijo}${nombre}`, dir: true, size: 0, count: 0 };
      carpetas.set(nombre, fila);
    }
    return fila;
  };
  for (const d of site.dirs) {
    if (!d.startsWith(prefijo)) continue;
    const resto = d.slice(prefijo.length);
    if (resto) carpeta(resto.split('/')[0]);
  }
  for (const f of site.files) {
    if (!f.path.startsWith(prefijo)) continue;
    const resto = f.path.slice(prefijo.length);
    const corte = resto.indexOf('/');
    if (corte < 0) archivos.push({ name: resto, path: f.path, dir: false, size: f.size, count: 0 });
    else {
      const fila = carpeta(resto.slice(0, corte));
      fila.size += f.size;
      fila.count += 1;
    }
  }
  const porNombre = (a: Fila, b: Fila) => a.name.localeCompare(b.name, 'es');
  return [...[...carpetas.values()].sort(porNombre), ...archivos.sort(porNombre)];
}

function migas(dir: string): { label: string; path: string }[] {
  const out = [{ label: 'Raíz', path: '' }];
  let acc = '';
  for (const seg of dir.split('/').filter(Boolean)) {
    acc = acc ? `${acc}/${seg}` : seg;
    out.push({ label: seg, path: acc });
  }
  return out;
}

/** Dirección pública de un archivo: la página de inicio de una carpeta es la carpeta. */
function urlPublica(dominio: string, ruta: string): string {
  const limpia = ruta.replace(/(^|\/)index\.html?$/i, '$1');
  return `http://${dominio}/${limpia.split('/').map(encodeURIComponent).join('/')}`;
}

function Plegable({ titulo, resumen, children }: { titulo: string; resumen: string; children: React.ReactNode }) {
  return (
    <details className="animate-details group rounded-xl border border-line bg-surface">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-3 text-sm transition-colors hover:text-txt">
        <ChevronRight size={13} className="shrink-0 text-subtle transition-transform group-open:rotate-90" />
        <span className="font-medium text-txt">{titulo}</span>
        <span className="min-w-0 flex-1 truncate text-xs text-subtle">{resumen}</span>
      </summary>
      <div className="details-body border-t border-line px-3.5 py-3.5">{children}</div>
    </details>
  );
}

/**
 * Pestaña «Web» de una web estática subida a Skyway: su contenido, cómo
 * publicarlo y cómo entregar el acceso. Soltar archivos los sube y publica la
 * web; los cambios menores (editar, mover, eliminar) quedan «sin publicar»
 * hasta pulsar «Publicar», para poder hacer varios seguidos.
 */
export default function SiteTab({
  service,
  domain,
  activeDeployment,
  lastDeployment,
  onVerPublicaciones,
  onChanged,
}: {
  service: Service;
  /** Dominio principal de la web, si tiene. */
  domain?: string;
  /** Publicación en curso, si la hay. */
  activeDeployment: Deployment | null;
  /** Último despliegue del servicio: si falló, los cambios siguen sin publicar y hay que decir por qué. */
  lastDeployment: Deployment | null;
  /** Abre la pestaña «Publicaciones», donde está el registro de cada una. */
  onVerPublicaciones: () => void;
  /** Algo ha cambiado fuera de esta pestaña (despliegues, ajustes): que el drawer recargue. */
  onChanged: () => void;
}) {
  const serviceId = service.id;
  const toast = useToast();
  const queryClient = useQueryClient();
  const [dir, setDir] = useState('');
  const [subida, setSubida] = useState<ProgresoSubida | null>(null);
  const [subiendoZip, setSubiendoZip] = useState(false);
  const [zipPendiente, setZipPendiente] = useState<File | null>(null);
  const [borrando, setBorrando] = useState<Fila | null>(null);
  const borrandoVisto = useLatched(borrando);
  const [renombrando, setRenombrando] = useState<Fila | null>(null);
  const [nombreNuevo, setNombreNuevo] = useState('');
  const [editando, setEditando] = useState<{ path: string; texto: string; original: string } | null>(null);
  const [abriendo, setAbriendo] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);

  const estado = useQuery({
    queryKey: ['site', serviceId],
    queryFn: () => api.get<SiteState>(`/services/${serviceId}/site`),
    // Con una publicación en curso o programada, se consulta hasta que termine.
    refetchInterval: (q) => (activeDeployment || q.state.data?.scheduled ? 4000 : false),
  });
  const refrescar = () => queryClient.invalidateQueries({ queryKey: ['site', serviceId] });

  // Al terminar una publicación cambia «sin publicar»: se vuelve a leer.
  const enCurso = activeDeployment?.id ?? null;
  useEffect(() => {
    if (!enCurso) void queryClient.invalidateQueries({ queryKey: ['site', serviceId] });
  }, [enCurso, queryClient, serviceId]);

  const site = estado.data;
  // Una carpeta que ya no existe (se borró o se sustituyó la web): se vuelve a la raíz.
  useEffect(() => {
    if (!site || !dir) return;
    const existe = site.dirs.includes(dir) || site.files.some((f) => f.path.startsWith(`${dir}/`));
    if (!existe) setDir('');
  }, [site, dir]);

  const filas = useMemo(() => (site ? filasDe(site, dir) : []), [site, dir]);

  const publicar = useMutation({
    mutationFn: () => api.post<{ deployment: Deployment | null }>(`/services/${serviceId}/site/publish`),
    onSuccess: () => {
      toast('Publicando la web…', 'ok');
      onChanged();
      void refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const ocupada = !!subida || subiendoZip;

  const subir = async (elegidos: ArchivoParaSubir[]) => {
    if (ocupada) return;
    if (esUnZip(elegidos)) {
      setZipPendiente(elegidos[0].file);
      return;
    }
    // En la raíz, arrastrar la carpeta de la web sube su contenido, no la
    // carpeta; dentro de una subcarpeta se respeta lo arrastrado tal cual.
    const archivos = dir === '' ? quitarCarpetaComun(elegidos).archivos : elegidos;
    setSubida({ hechos: 0, total: archivos.length, bytes: 0, bytesTotal: 1 });
    try {
      const res = await subirArchivos(serviceId, archivos, setSubida, dir);
      if (res.fallos.length > 0) {
        toast(
          `No se han podido subir ${res.fallos.length} de ${archivos.length} archivos. ${res.fallos[0].path}: ${res.fallos[0].error}`,
          'err',
        );
      }
      if (res.subidos > 0) publicar.mutate();
    } finally {
      setSubida(null);
      void refrescar();
    }
  };

  const subirElZip = async (reemplazar: boolean) => {
    const zip = zipPendiente;
    if (!zip) return;
    setZipPendiente(null);
    setSubiendoZip(true);
    try {
      const res = await subirZip(serviceId, zip, reemplazar);
      toast(
        `ZIP extraído: ${res.files} ${res.files === 1 ? 'archivo' : 'archivos'} (${fmtBytes(res.bytes)})` +
          (res.strippedRoot ? `, sin la carpeta «${res.strippedRoot}» que los contenía.` : '.'),
        'ok',
      );
      publicar.mutate();
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setSubiendoZip(false);
      void refrescar();
    }
  };

  const borrar = useMutation({
    mutationFn: (fila: Fila) => api.post(`/services/${serviceId}/site/delete`, { paths: [fila.path] }),
    onSuccess: () => {
      setBorrando(null);
      void refrescar();
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      setBorrando(null);
    },
  });

  const mover = useMutation({
    mutationFn: (v: { from: string; to: string }) => api.post(`/services/${serviceId}/site/move`, v),
    onSuccess: () => {
      setRenombrando(null);
      void refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const abrirEditor = async (archivo: Fila) => {
    setAbriendo(archivo.path);
    try {
      const texto = await leerTexto(serviceId, archivo.path);
      setEditando({ path: archivo.path, texto, original: texto });
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setAbriendo(null);
    }
  };

  const guardarEdicion = async (yPublicar: boolean) => {
    if (!editando) return;
    setGuardando(true);
    try {
      await guardarTexto(serviceId, editando.path, editando.texto);
      setEditando(null);
      if (yPublicar) publicar.mutate();
      else toast('Archivo guardado. Publica la web para aplicar el cambio.', 'ok');
      void refrescar();
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setGuardando(false);
    }
  };

  if (estado.isLoading) {
    return (
      <div className="space-y-2.5 p-4 sm:px-5" aria-busy>
        <Skeleton className="h-14 w-full rounded-xl" />
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }
  if (!site) {
    return (
      <div className="p-5">
        <ErrorState
          title="No se ha podido cargar el contenido de la web"
          error={estado.error}
          onRetry={() => estado.refetch()}
          retrying={estado.isFetching}
        />
      </div>
    );
  }

  const vacia = site.files.length === 0;
  const publicando = !!activeDeployment || publicar.isPending;
  // La última publicación falló y lo que hay aquí sigue sin estar en línea.
  const fallida = !publicando && site.pending && lastDeployment?.status === 'failed';
  const porcentaje = subida && subida.bytesTotal > 0 ? Math.round((subida.bytes / subida.bytesTotal) * 100) : 0;
  const ocupado = Math.min(100, Math.round((site.bytes / site.limits.siteBytes) * 100));

  return (
    <div className="flex flex-col gap-3.5 p-4 sm:px-5">
      {/* Estado de la publicación: lo primero que se quiere saber al entrar. */}
      <div
        className={cx(
          'flex flex-col gap-2.5 rounded-xl border px-3.5 py-3 text-xs sm:flex-row sm:items-center sm:gap-3',
          publicando
            ? 'border-warn/35 bg-warn/[.07]'
            : fallida
              ? 'border-err/35 bg-err/[.07]'
              : site.pending && !vacia
                ? 'border-acc/35 bg-acc/[.09]'
                : 'border-line bg-surface2/60',
        )}
        role="status"
      >
        <span className="flex min-w-0 flex-1 items-start gap-2.5">
          {publicando ? (
            <Loader2 size={15} className="mt-px shrink-0 animate-spin text-warn" aria-hidden />
          ) : fallida ? (
            <TriangleAlert size={15} className="mt-px shrink-0 text-err" aria-hidden />
          ) : site.pending ? (
            <Rocket size={15} className="mt-px shrink-0 text-acc-soft" aria-hidden />
          ) : (
            <CheckCircle2 size={15} className="mt-px shrink-0 text-ok" aria-hidden />
          )}
          <span className="min-w-0 leading-snug text-sub">
            {publicando ? (
              <>
                <span className="font-semibold text-txt">Publicando la web.</span> La versión anterior sigue en línea hasta que la
                nueva esté lista.
              </>
            ) : site.scheduled ? (
              <>
                <span className="font-semibold text-txt">Cambios recibidos con las credenciales de la web.</span> Se publican solos
                en unos segundos.
              </>
            ) : vacia && !site.published ? (
              <>
                <span className="font-semibold text-txt">La web todavía no tiene contenido.</span> Sube sus archivos para publicarla.
              </>
            ) : fallida ? (
              <>
                <span className="font-semibold text-err">La última publicación ha fallado.</span>{' '}
                {site.published ? 'Los visitantes siguen viendo la versión anterior.' : 'La web todavía no está en línea.'}{' '}
                <button type="button" onClick={onVerPublicaciones} className="font-medium text-txt underline underline-offset-2">
                  Ver el registro
                </button>
              </>
            ) : site.pending ? (
              <>
                <span className="font-semibold text-txt">Hay cambios sin publicar.</span> Lo que ven los visitantes no cambia hasta
                que se publique.
              </>
            ) : (
              <>
                <span className="font-semibold text-txt">La web está publicada</span> con el contenido de esta pestaña.
              </>
            )}
            {!domain && site.published && ' Añade un dominio en Ajustes para que sea accesible desde fuera.'}
          </span>
        </span>
        <span className="flex shrink-0 flex-wrap items-center gap-2">
          {domain && site.published && (
            <a
              href={`http://${domain}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-xs text-sub hover:border-line2 hover:text-txt"
            >
              <Globe size={12} aria-hidden /> Ver la web <ExternalLink size={11} aria-hidden />
            </a>
          )}
          {site.pending && !publicando && !site.scheduled && !(vacia && !site.published) && (
            <Button size="sm" onClick={() => publicar.mutate()} loading={publicar.isPending}>
              <Rocket size={13} /> {fallida ? 'Volver a publicar' : 'Publicar'}
            </Button>
          )}
        </span>
      </div>

      {subida || subiendoZip ? (
        <div className="rounded-xl border border-line bg-bg px-3.5 py-3" role="status" aria-live="polite">
          <div className="h-1.5 overflow-hidden rounded-full bg-surface2">
            <div
              className={cx('h-full rounded-full bg-acc transition-[width] duration-200', subiendoZip && 'animate-pulse')}
              style={{ width: subiendoZip ? '100%' : `${porcentaje}%` }}
            />
          </div>
          <p className="mt-1.5 text-xs text-sub">
            {subiendoZip ? 'Subiendo y extrayendo el ZIP…' : `Subiendo ${subida!.hechos} de ${subida!.total} archivos…`}
          </p>
        </div>
      ) : (
        <ZonaSubida
          compacta={!vacia}
          onArchivos={subir}
          titulo={vacia ? undefined : dir ? `Arrastra archivos para subirlos a «${dir}»` : 'Arrastra archivos, una carpeta o un ZIP para subirlos'}
          detalle={
            vacia
              ? 'Páginas HTML con sus estilos, imágenes y scripts. Al terminar la subida, la web se publica.'
              : 'Al terminar la subida, la web se publica.'
          }
        />
      )}

      {!vacia && (
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5">
              {migas(dir).map((m, i, arr) => (
                <span key={m.path} className="flex items-center gap-0.5">
                  <button
                    onClick={() => setDir(m.path)}
                    className={cx(
                      'max-w-[160px] truncate rounded px-1 py-0.5 transition-colors hover:bg-surface2 hover:text-txt max-sm:py-2.5',
                      i === arr.length - 1 ? 'font-medium text-txt' : 'text-sub',
                    )}
                  >
                    {m.label}
                  </button>
                  {i < arr.length - 1 && <ChevronRight size={11} className="text-subtle" aria-hidden />}
                </span>
              ))}
            </div>
            <a
              href={`/api/services/${serviceId}/site/download`}
              className="press inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-subtle transition-colors hover:bg-surface2 hover:text-txt max-sm:p-2.5"
              title="Descargar toda la web en un ZIP"
            >
              <Download size={12} aria-hidden /> ZIP
            </a>
            <button
              onClick={() => estado.refetch()}
              className="press rounded-md p-1 text-subtle transition-colors hover:bg-surface2 hover:text-txt max-sm:p-2.5"
              title="Recargar"
              aria-label="Recargar el listado"
            >
              <RefreshCw size={12} className={cx(estado.isFetching && 'animate-spin')} />
            </button>
          </div>

          <div className="overflow-hidden rounded-xl border border-line">
            {dir !== '' && (
              <button
                onClick={() => setDir(dir.split('/').slice(0, -1).join('/'))}
                className="flex w-full items-center gap-2 border-b border-line/60 px-3 py-2 text-left text-xs text-sub transition-colors hover:bg-surface2"
              >
                <Folder size={14} className="text-subtle" aria-hidden />
                <span className="font-mono">..</span>
              </button>
            )}
            {filas.length === 0 ? (
              <EmptyState compact icon={<FolderOpen />} title="No hay archivos en esta carpeta" />
            ) : (
              filas.map((fila) => {
                const esInicio = !fila.dir && dir === '' && fila.name === site.index;
                return (
                  <div
                    key={fila.path}
                    className="group flex items-center gap-2 border-b border-line/60 px-3 py-2 text-xs last:border-b-0 hover:bg-surface2"
                  >
                    {fila.dir ? (
                      <button onClick={() => setDir(fila.path)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                        <Folder size={14} className="shrink-0 text-acc-soft" aria-hidden />
                        <span className="truncate font-mono text-sub group-hover:text-txt">{fila.name}</span>
                        <span className="shrink-0 text-micro text-subtle">
                          {fila.count} {fila.count === 1 ? 'archivo' : 'archivos'}
                        </span>
                      </button>
                    ) : (
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        {/\.html?$/i.test(fila.name) ? (
                          <FileCode2 size={14} className="shrink-0 text-subtle" aria-hidden />
                        ) : (
                          <FileIcon size={14} className="shrink-0 text-subtle" aria-hidden />
                        )}
                        <span className="truncate font-mono text-sub">{fila.name}</span>
                        {esInicio && (
                          <span className="shrink-0 rounded-md border border-ok/30 bg-ok/10 px-1.5 py-px text-micro text-ok">inicio</span>
                        )}
                      </div>
                    )}
                    <span className="tnum w-16 shrink-0 text-right text-micro text-subtle">{fmtBytes(fila.size)}</span>
                    <div className="flex shrink-0 items-center gap-0.5 max-sm:gap-1">
                      {!fila.dir && domain && site.published && (
                        <a
                          href={urlPublica(domain, fila.path)}
                          target="_blank"
                          rel="noreferrer"
                          className="rounded-md p-1 text-subtle transition-colors hover:bg-bg hover:text-txt max-sm:p-2.5"
                          title="Abrir en la web publicada"
                          aria-label={`Abrir ${fila.name} en la web publicada`}
                        >
                          <ExternalLink size={13} />
                        </a>
                      )}
                      {!fila.dir && esEditable(fila.name, fila.size) && (
                        <button
                          onClick={() => abrirEditor(fila)}
                          disabled={abriendo === fila.path}
                          className="rounded-md p-1 text-subtle transition-colors hover:bg-bg hover:text-txt disabled:opacity-40 max-sm:p-2.5"
                          title="Editar"
                          aria-label={`Editar ${fila.name}`}
                        >
                          {abriendo === fila.path ? <Loader2 size={13} className="animate-spin" /> : <SquarePen size={13} />}
                        </button>
                      )}
                      {!fila.dir && (
                        <a
                          href={`/api/services/${serviceId}/site/file?path=${encodeURIComponent(fila.path)}`}
                          className="rounded-md p-1 text-subtle transition-colors hover:bg-bg hover:text-txt max-sm:p-2.5"
                          title="Descargar"
                          aria-label={`Descargar ${fila.name}`}
                        >
                          <Download size={13} />
                        </a>
                      )}
                      <button
                        onClick={() => {
                          setRenombrando(fila);
                          setNombreNuevo(fila.name);
                        }}
                        className="rounded-md p-1 text-subtle transition-colors hover:bg-bg hover:text-txt max-sm:p-2.5"
                        title="Cambiar el nombre"
                        aria-label={`Cambiar el nombre de ${fila.name}`}
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        onClick={() => setBorrando(fila)}
                        className="rounded-md p-1 text-subtle transition-colors hover:bg-err/10 hover:text-err max-sm:p-2.5"
                        title="Eliminar"
                        aria-label={`Eliminar ${fila.name}`}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {!site.index && (
            <p className="mt-2 flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs text-sub">
              <TriangleAlert size={13} className="mt-px shrink-0 text-warn" aria-hidden />
              <span>
                No hay <span className="font-mono">index.html</span> en la raíz: la dirección principal de la web no muestra ninguna
                página. Cambia el nombre de la página de inicio a <span className="font-mono">index.html</span>; las demás siguen
                disponibles por su nombre.
              </span>
            </p>
          )}

          <p className="mt-2 text-xs text-subtle">
            {site.files.length} {site.files.length === 1 ? 'archivo' : 'archivos'} · {fmtBytes(site.bytes)} de{' '}
            {fmtBytes(site.limits.siteBytes)} ({ocupado} %) · hasta {fmtBytes(site.limits.fileBytes)} por archivo
          </p>
        </div>
      )}

      <Plegable
        titulo="Opciones de la web"
        resumen={[
          service.config.staticSite?.auth ? 'Protegida con contraseña' : 'Pública',
          service.config.staticSite?.spa ? 'una sola página' : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        <OpcionesWeb
          service={service}
          onSaved={() => {
            onChanged();
            void refrescar();
          }}
        />
      </Plegable>

      <Plegable titulo="Acceso con credenciales" resumen={site.access ? `Usuario: ${site.access.username}` : 'Sin credenciales'}>
        <AccesoWeb serviceId={serviceId} site={site} onChanged={refrescar} />
      </Plegable>

      {/* ZIP: añadir o sustituir. No es un ConfirmModal porque son dos acciones, no una confirmación. */}
      <Modal open={!!zipPendiente} onClose={() => setZipPendiente(null)} title="Subir un ZIP">
        <div className="flex flex-col gap-4">
          <p className="text-sm text-sub">
            {vacia
              ? 'El contenido del ZIP será el contenido de la web.'
              : 'Elige si el contenido del ZIP se añade a la web o la sustituye por completo.'}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => setZipPendiente(null)}>
              Cancelar
            </Button>
            {!vacia && (
              <Button variant="secondary" onClick={() => subirElZip(false)}>
                Añadir a la web
              </Button>
            )}
            <Button onClick={() => subirElZip(true)}>{vacia ? 'Subir y publicar' : 'Sustituir toda la web'}</Button>
          </div>
        </div>
      </Modal>

      <Modal open={!!renombrando} onClose={() => setRenombrando(null)} title="Cambiar el nombre">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const nombre = nombreNuevo.trim();
            if (!renombrando || !nombre || nombre === renombrando.name) return;
            mover.mutate({ from: renombrando.path, to: dir ? `${dir}/${nombre}` : nombre });
          }}
          className="flex flex-col gap-4"
        >
          <Field label="Nombre" hint="Los enlaces de otras páginas a este archivo no se actualizan.">
            <input
              className="input font-mono sm:text-xs"
              value={nombreNuevo}
              onChange={(e) => setNombreNuevo(e.target.value)}
              autoFocus
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setRenombrando(null)}>
              Cancelar
            </Button>
            <Button type="submit" loading={mover.isPending} disabled={!nombreNuevo.trim() || nombreNuevo.trim() === renombrando?.name}>
              Guardar
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={!!editando}
        onClose={() => setEditando(null)}
        title={editando ? `Editar ${editando.path}` : 'Editar'}
        wide
        dirty={!!editando && editando.texto !== editando.original}
      >
        {editando && (
          <div className="flex flex-col gap-3">
            <textarea
              className="input h-[55vh] w-full resize-none py-2.5 font-mono text-xs leading-relaxed"
              value={editando.texto}
              onChange={(e) => setEditando({ ...editando, texto: e.target.value })}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              aria-label={`Contenido de ${editando.path}`}
            />
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditando(null)}>
                Cancelar
              </Button>
              <Button variant="secondary" loading={guardando} disabled={editando.texto === editando.original} onClick={() => guardarEdicion(false)}>
                Guardar
              </Button>
              <Button loading={guardando} disabled={editando.texto === editando.original} onClick={() => guardarEdicion(true)}>
                Guardar y publicar
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={!!borrando}
        onClose={() => setBorrando(null)}
        onConfirm={() => borrando && borrar.mutate(borrando)}
        loading={borrar.isPending}
        title={`Eliminar ${borrandoVisto?.dir ? 'carpeta' : 'archivo'}`}
        message={
          borrandoVisto?.dir
            ? `Se eliminará la carpeta «${borrandoVisto.name}» y todo su contenido. La web publicada no cambia hasta que se publique de nuevo.`
            : `Se eliminará «${borrandoVisto?.name ?? ''}». La web publicada no cambia hasta que se publique de nuevo.`
        }
      />
    </div>
  );
}

