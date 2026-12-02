import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, FileArchive, FolderOpen, TriangleAlert, X } from 'lucide-react';
import { api } from '../../api';
import { useRootDomain } from '../../hooks';
import { DnsAutoResult, Deployment, GithubRepo, Service } from '../../types';
import { cx, fmtBytes } from '../../utils';
import {
  ArchivoParaSubir,
  esUnZip,
  nombreSugerido,
  paginaDeInicio,
  ProgresoSubida,
  quitarCarpetaComun,
  subirArchivos,
  subirZip,
} from '../../webEstatica';
import { avisoDns } from '../DnsAutoResult';
import {
  GithubRepoPicker,
  GithubSource,
  GithubSourceSelect,
  NO_SOURCE,
  RepoAccessHint,
  useGithubBranches,
  useGithubSources,
} from '../GithubSource';
import { ModuleLogo } from '../ModuleIcon';
import { Button, Field, Segmented, useToast } from '../ui';
import ZonaSubida from './ZonaSubida';

type Origen = 'subir' | 'github';
type Fase = 'creando' | 'subiendo' | 'publicando';

/** Misma normalización que el servidor, para proponer el subdominio que tendrá. */
const slugDe = (valor: string): string =>
  valor
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');

interface RespuestaAlta {
  service: Service;
  deployment: Deployment | null;
  dns?: DnsAutoResult[];
}

/**
 * Alta de una web estática: páginas HTML y sus recursos, sin servidor. Dos
 * orígenes: subir los archivos (una carpeta, sueltos o un ZIP) o publicar una
 * carpeta de un repositorio de GitHub. En los dos casos, lo que se despliega
 * es un contenedor con un servidor web que Skyway prepara: no hay Dockerfile
 * que escribir ni puerto que elegir.
 */
export default function NuevaWebEstatica({
  projectId,
  activo,
  onBack,
  onCreated,
  onDirty,
}: {
  projectId: string;
  /** El paso está en pantalla (para no consultar GitHub con el modal cerrado). */
  activo: boolean;
  onBack?: () => void;
  onCreated: (serviceId: string) => void;
  /** Hay algo escrito o elegido que se perdería al cerrar. */
  onDirty?: (dirty: boolean) => void;
}) {
  const toast = useToast();
  const rootDomain = useRootDomain(activo);
  const [origen, setOrigen] = useState<Origen>('subir');
  const [name, setName] = useState('');
  const [domain, setDomain] = useState('');
  const [archivos, setArchivos] = useState<ArchivoParaSubir[]>([]);
  const [carpeta, setCarpeta] = useState<string | null>(null);
  const [fase, setFase] = useState<Fase | null>(null);
  const [progreso, setProgreso] = useState<ProgresoSubida | null>(null);

  const [source, setSource] = useState<GithubSource>(NO_SOURCE);
  const [repoUrl, setRepoUrl] = useState('');
  const [repoFilter, setRepoFilter] = useState('');
  const [branch, setBranch] = useState('main');
  const [rootDir, setRootDir] = useState('');
  const [spa, setSpa] = useState(false);

  const sources = useGithubSources(projectId, activo);
  const hasSources = sources.installations.length > 0 || sources.connectors.length > 0;
  const selectedRepo = repoUrl.replace(/^https:\/\/github\.com\//, '');
  const branches = useGithubBranches(source, selectedRepo, activo && origen === 'github');

  const hayAlgo = Boolean(name || domain || archivos.length > 0 || repoUrl || rootDir || source !== NO_SOURCE);
  useEffect(() => {
    onDirty?.(hayAlgo);
  }, [hayAlgo, onDirty]);

  const zip = esUnZip(archivos);
  const bytes = useMemo(() => archivos.reduce((n, a) => n + a.file.size, 0), [archivos]);
  const inicio = useMemo(() => (zip ? null : paginaDeInicio(archivos.map((a) => a.path))), [archivos, zip]);

  const elegir = (nuevos: ArchivoParaSubir[]) => {
    const { archivos: limpios, carpeta: quitada } = quitarCarpetaComun(nuevos);
    setArchivos(limpios);
    setCarpeta(quitada);
    if (!name.trim()) setName(nombreSugerido(limpios, quitada));
  };

  const nombreFinal =
    name.trim() ||
    (origen === 'github' ? repoUrl.split('/').filter(Boolean).pop()?.replace(/\.git$/, '') : '') ||
    'web';
  const sugerido = rootDomain ? `${slugDe(nombreFinal) || 'web'}.${rootDomain}` : null;
  const dominios = domain.trim() ? [domain.trim().toLowerCase()] : [];

  const crearSubida = async () => {
    setFase('creando');
    let id: string | null = null;
    try {
      const alta = await api.post<RespuestaAlta>(`/projects/${projectId}/services`, {
        type: 'static',
        name: nombreFinal,
        domains: dominios,
        // Con archivos, la primera publicación la lanza la subida: así la web
        // no pasa unos segundos enseñando «Web en preparación».
        deploy: archivos.length === 0,
      });
      id = alta.service.id;
      const aviso = avisoDns(alta.dns);
      if (aviso) toast(aviso.message, aviso.kind);
      if (archivos.length > 0) {
        setFase('subiendo');
        if (zip) {
          await subirZip(id, archivos[0].file, true);
        } else {
          const res = await subirArchivos(id, archivos, setProgreso);
          if (res.fallos.length > 0) {
            toast(
              `No se han podido subir ${res.fallos.length} de ${archivos.length} archivos. Vuelve a subirlos en la pestaña «Web».`,
              'err',
            );
          }
        }
        setFase('publicando');
        await api.post(`/services/${id}/site/publish`);
      }
      toast(archivos.length > 0 ? 'Web creada. Publicando…' : 'Web creada. Sube tus archivos en la pestaña «Web».', 'ok');
      onCreated(id);
    } catch (err) {
      toast((err as Error).message, 'err');
      // Si la web llegó a crearse, se abre igualmente: desde su pestaña se reintenta la subida.
      if (id) onCreated(id);
    } finally {
      setFase(null);
      setProgreso(null);
    }
  };

  const crearDeRepo = async () => {
    setFase('creando');
    try {
      const alta = await api.post<RespuestaAlta>(`/projects/${projectId}/services`, {
        type: 'git',
        name: nombreFinal,
        repoUrl: repoUrl.trim(),
        branch: branch.trim() || 'main',
        builder: 'static',
        ...(spa ? { staticSite: { spa: true } } : {}),
        ...(rootDir.trim() ? { rootDir: rootDir.trim() } : {}),
        ...(source.kind === 'app' ? { githubInstallationId: source.id } : {}),
        ...(source.kind === 'pat' ? { connectorId: source.id } : {}),
        domains: dominios,
      });
      const aviso = avisoDns(alta.dns);
      if (aviso) toast(aviso.message, aviso.kind);
      toast('Web creada. Publicando…', 'ok');
      onCreated(alta.service.id);
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setFase(null);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (fase) return;
    if (origen === 'subir') void crearSubida();
    else void crearDeRepo();
  };

  const pickRepo = (r: GithubRepo) => {
    setRepoUrl(`https://github.com/${r.fullName}`);
    setBranch(r.defaultBranch);
  };

  const porcentaje = progreso && progreso.bytesTotal > 0 ? Math.round((progreso.bytes / progreso.bytesTotal) * 100) : 0;
  const textoFase =
    fase === 'creando'
      ? 'Creando la web…'
      : fase === 'subiendo'
        ? zip
          ? 'Subiendo el ZIP…'
          : `Subiendo ${progreso?.hechos ?? 0} de ${progreso?.total ?? archivos.length} archivos…`
        : fase === 'publicando'
          ? 'Publicando…'
          : '';

  return (
    <form onSubmit={submit} className="space-y-4">
      <Segmented<Origen>
        full
        label="Origen de la web"
        value={origen}
        onChange={setOrigen}
        options={[
          { key: 'subir', label: 'Subir archivos' },
          { key: 'github', label: 'Repositorio de GitHub', icon: <ModuleLogo kind="github" size={13} /> },
        ]}
      />

      {origen === 'subir' && (
        <>
          {archivos.length === 0 ? (
            <ZonaSubida
              onArchivos={elegir}
              ocupada={!!fase}
              detalle="Carpeta, archivos HTML o ZIP."
            />
          ) : (
            <div className="rounded-xl border border-line bg-bg px-3.5 py-3">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-acc/[.12] text-acc-soft">
                  {zip ? <FileArchive size={16} aria-hidden /> : <FolderOpen size={16} aria-hidden />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-txt">
                    {zip ? archivos[0].file.name : carpeta ? `Carpeta «${carpeta}»` : archivos.length === 1 ? archivos[0].path : 'Archivos seleccionados'}
                  </p>
                  <p className="mt-0.5 text-xs text-sub">
                    {zip
                      ? `Archivo ZIP de ${fmtBytes(bytes)}`
                      : `${archivos.length} ${archivos.length === 1 ? 'archivo' : 'archivos'} (${fmtBytes(bytes)})`}
                  </p>
                  {!zip && (
                    <p className={cx('mt-1.5 flex items-start gap-1.5 text-xs', inicio ? 'text-ok' : 'text-warn')}>
                      {inicio ? (
                        <CheckCircle2 size={13} className="mt-px shrink-0" aria-hidden />
                      ) : (
                        <TriangleAlert size={13} className="mt-px shrink-0" aria-hidden />
                      )}
                      <span>
                        {inicio ? `Página de inicio: ${inicio}` : 'Falta index.html: la web no tendrá página de inicio.'}
                      </span>
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setArchivos([]);
                    setCarpeta(null);
                  }}
                  disabled={!!fase}
                  className="press rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt disabled:opacity-40 max-sm:p-2.5"
                  title="Quitar la selección"
                  aria-label="Quitar la selección"
                >
                  <X size={14} />
                </button>
              </div>
              {fase && (
                <div className="mt-3" role="status" aria-live="polite">
                  <div className="h-1.5 overflow-hidden rounded-full bg-surface2">
                    <div
                      className={cx('h-full w-full origin-left rounded-full bg-acc transition-transform duration-200', (fase !== 'subiendo' || zip) && 'animate-pulse')}
                      style={{ transform: `scaleX(${fase === 'subiendo' && !zip ? Math.min(1, Math.max(0, porcentaje / 100)) : 1})` }}
                    />
                  </div>
                  <p className="mt-1.5 text-xs text-sub">{textoFase}</p>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {origen === 'github' && (
        <>
          {hasSources ? (
            <Field label="Cuenta de GitHub">
              <GithubSourceSelect
                sources={sources}
                value={source}
                onChange={(next) => {
                  setSource(next);
                  setRepoUrl('');
                  setRepoFilter('');
                  setBranch('main');
                }}
              />
            </Field>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-line bg-bg px-3.5 py-3">
              <p className="min-w-0 flex-1 text-xs text-sub">Sin cuenta conectada: solo repositorios públicos.</p>
              {sources.appConfigured && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    window.location.href = `/api/github/app/install?projectId=${encodeURIComponent(projectId)}`;
                  }}
                >
                  <ModuleLogo kind="github" size={13} /> Conectar con GitHub
                </Button>
              )}
            </div>
          )}
          {source.kind !== 'none' ? (
            <Field label="Repositorio" hint={selectedRepo ? undefined : 'Selecciona un repositorio.'}>
              <GithubRepoPicker
                source={source}
                selected={selectedRepo}
                filter={repoFilter}
                onFilter={setRepoFilter}
                onPick={pickRepo}
                enabled={activo && origen === 'github'}
                projectId={projectId}
              />
            </Field>
          ) : (
            <Field label="Repositorio" hint="URL o usuario/repositorio.">
              <input
                className="input font-mono"
                placeholder="https://github.com/usuario/mi-web"
                value={repoUrl}
                onChange={(e) => setRepoUrl(e.target.value)}
                required
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <RepoAccessHint source={source} repo={repoUrl} projectId={projectId} enabled={activo && origen === 'github'} />
            </Field>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Rama">
              {source.kind !== 'none' && (branches.data?.branches.length ?? 0) > 0 ? (
                <select className="input" value={branch} onChange={(e) => setBranch(e.target.value)}>
                  {branches.data!.branches.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              ) : (
                <input className="input" value={branch} onChange={(e) => setBranch(e.target.value)} />
              )}
            </Field>
            <Field label="Carpeta" hint="Opcional. Por ejemplo, public.">
              <input
                className="input font-mono"
                placeholder="."
                value={rootDir}
                onChange={(e) => setRootDir(e.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </Field>
          </div>
          <label className="flex items-start gap-2.5 text-xs text-sub">
            <input type="checkbox" className="mt-0.5" checked={spa} onChange={(e) => setSpa(e.target.checked)} />
            <span>Aplicación de una sola página (React, Vue, Angular).</span>
          </label>
          <p className="text-xs text-subtle">
            Publicación automática en cada push a <span className="font-mono">{branch || 'main'}</span>. Sin compilación.
          </p>
        </>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Nombre">
          <input
            className="input"
            placeholder={origen === 'github' ? 'Nombre del repositorio' : 'Mi web'}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
          />
        </Field>
        <Field
          label="Dominio (opcional)"
          hint={
            sugerido && !domain.trim() ? (
              <button type="button" className="text-acc-soft hover:underline" onClick={() => setDomain(sugerido)}>
                Usar {sugerido}
              </button>
            ) : (
              'Puedes añadirlo después en Ajustes.'
            )
          }
        >
          <input
            className="input font-mono"
            placeholder={sugerido ?? 'www.midominio.com'}
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </Field>
      </div>

      <div className="flex justify-between pt-1">
        {onBack ? (
          <Button type="button" variant="ghost" onClick={onBack} disabled={!!fase}>
            Atrás
          </Button>
        ) : (
          <span />
        )}
        <Button type="submit" loading={!!fase} disabled={origen === 'github' && !repoUrl.trim()}>
          {fase ? textoFase : origen === 'github' || archivos.length > 0 ? 'Crear y publicar' : 'Crear web vacía'}
        </Button>
      </div>
    </form>
  );
}
