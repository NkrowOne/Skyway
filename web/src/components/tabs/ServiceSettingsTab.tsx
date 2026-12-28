import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BarChart3, ChevronRight, Cpu, FileText, Globe, HardDrive, Network, Plus, Power, Share2, Star, X } from 'lucide-react';
import { api } from '../../api';
import {
  AutoDeployStatus,
  CloudflareProxyResult,
  DbTemplate,
  DnsAutoResult,
  Me,
  Service,
  ServiceDeployInfo,
  ServiceWebhookInfo,
} from '../../types';
import { avisoRootDir, cx, timeAgo } from '../../utils';
import { avisoDns } from '../DnsAutoResult';
import CompartirServicio from '../CompartirServicio';
import DomainsEditor from '../DomainsEditor';
import {
  GithubSource,
  GithubSourceSelect,
  NO_SOURCE,
  RepoAccessHint,
  sourceFromConfig,
  sourceStillConnected,
  sourceToConfig,
  useGithubSources,
} from '../GithubSource';
import { ModuleLogo, moduleKind } from '../ModuleIcon';
import { esWebDeRepositorio, esWebSubida } from '../../webEstatica';
import PuertosAdicionales, { FilaPuerto, puertosParaGuardar } from '../PuertosAdicionales';
import OpcionesWeb from '../web-estatica/OpcionesWeb';
import { Button, ConfirmModal, CopyButton, EditorBar, Field, useFlash, useToast } from '../ui';

/** Card de sección: el icono anota el título a escala de texto, sin caja. */
function SectionCard({
  icon,
  iconClass,
  title,
  description,
  children,
  className,
}: {
  icon: React.ReactNode;
  iconClass: string;
  title: string;
  /** Opcional: si el título ya lo dice todo, una descripción solo repite. */
  description?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cx('rounded-xl border border-line bg-bg p-4', className)}>
      <div className="mb-3.5">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <span aria-hidden className={cx('[&>svg]:block', iconClass)}>
            {icon}
          </span>
          {title}
        </h3>
        {description && <p className="mt-1 text-xs text-subtle">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/**
 * Lo que se toca una vez en la vida (Dockerfile, comandos, healthcheck) va
 * plegado: mezclado con el nombre y la rama convertía «General» en doce campos
 * seguidos donde lo frecuente costaba lo mismo de encontrar que lo raro.
 */
function Avanzado({ children, resumen }: { children: React.ReactNode; resumen: string }) {
  return (
    <details className="animate-details group rounded-lg border border-line bg-surface">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-sm text-sub transition-colors hover:text-txt">
        <ChevronRight size={13} className="shrink-0 text-subtle transition-transform group-open:rotate-90" />
        <span className="font-medium">Avanzado</span>
        <span className="min-w-0 flex-1 truncate text-xs text-subtle">{resumen}</span>
      </summary>
      <div className="details-body flex flex-col gap-3 border-t border-line px-3 py-3">{children}</div>
    </details>
  );
}

interface FormState {
  name: string;
  repoUrl: string;
  /** Cuenta de GitHub con la que clonar: instalación de la App o token personal. */
  source: GithubSource;
  branch: string;
  rootDir: string;
  dockerfilePath: string;
  builder: 'auto' | 'dockerfile' | 'nixpacks' | 'static';
  startCmd: string;
  buildCmd: string;
  port: string;
  version: string;
  image: string;
  domains: string[];
  /** Dominios cuya pareja con o sin www se ha descartado (`dominiosSinPareja`). */
  sinPareja: string[];
  hostPort: string;
  /** Puertos públicos adicionales; `hostPort` vacío = lo asigna Skyway. */
  extraPorts: FilaPuerto[];
  cpus: string;
  memoryMb: string;
  diskMb: string;
  alertsMuted: boolean;
  autoDeploy: boolean;
  autoImportEnv: boolean;
  visitas: boolean;
  analitica: boolean;
  pruebaCookies: boolean;
  resenasGoogle: boolean;
  healthcheckPath: string;
  replicas: string;
  volumePaths: string[];
  /** «Al desplegar»: 'auto' = sin elección (lo decide Skyway con la regla de `estrategiaDespliegue`). */
  deployStrategy: 'auto' | 'overlap' | 'recreate';
  /** Gracia de parada en segundos; vacío = RAILWAY_DEPLOYMENT_DRAINING_SECONDS o 30. */
  stopGraceSeconds: string;
  stopCommand: string;
}

function formFromService(service: Service): FormState {
  const cfg = service.config;
  const isImage = service.type === 'image';
  return {
    name: service.name,
    repoUrl: cfg.repoUrl ?? '',
    source: sourceFromConfig(cfg),
    branch: cfg.branch ?? 'main',
    rootDir: cfg.rootDir ?? '',
    dockerfilePath: cfg.dockerfilePath ?? '',
    builder: cfg.builder ?? 'auto',
    startCmd: cfg.startCmd ?? '',
    buildCmd: (cfg as any).buildCmd ?? '',
    port: isImage ? (cfg.port ? String(cfg.port) : '') : String(cfg.port ?? 3000),
    version: cfg.version ?? '',
    image: cfg.image ?? '',
    domains: cfg.domains ?? [],
    sinPareja: cfg.dominiosSinPareja ?? [],
    hostPort: cfg.hostPort ? String(cfg.hostPort) : '',
    extraPorts: (cfg.extraPorts ?? []).map((p) => ({ protocol: p.protocol, port: String(p.port), hostPort: String(p.hostPort) })),
    cpus: cfg.cpus ? String(cfg.cpus) : '',
    memoryMb: cfg.memoryMb ? String(cfg.memoryMb) : '',
    diskMb: cfg.diskMb ? String(cfg.diskMb) : '',
    alertsMuted: !!(cfg as any).alertsMuted,
    // Opt-out: ausente = activado (solo `false` lo desactiva).
    autoDeploy: (cfg as any).autoDeploy !== false,
    autoImportEnv: cfg.autoImportEnv !== false,
    visitas: !!cfg.visitas,
    analitica: cfg.analitica === 'propia',
    pruebaCookies: cfg.pruebaCookies === true,
    resenasGoogle: !!cfg.resenasGoogle,
    healthcheckPath: cfg.healthcheckPath ?? '',
    replicas: String((cfg as any).replicas ?? 1),
    volumePaths: ((cfg as any).volumes ?? []).map((v: { containerPath: string }) => v.containerPath),
    deployStrategy: cfg.deployStrategy ?? 'auto',
    stopGraceSeconds: typeof cfg.stopGraceSeconds === 'number' ? String(cfg.stopGraceSeconds) : '',
    stopCommand: cfg.stopCommand ?? '',
  };
}

/** Texto de cada estrategia, igual que en el registro del despliegue. */
const ESTRATEGIA = {
  recreate: {
    nombre: 'Una sola copia',
    descripcion:
      'Una sola copia: se detiene la versión anterior antes de iniciar la nueva; unos segundos sin servicio. Recomendado para bots y workers.',
  },
  overlap: {
    nombre: 'Sin corte',
    descripcion: 'Sin corte: la versión nueva se valida antes de retirar la anterior; durante unos segundos hay dos copias.',
  },
} as const;

/** Línea de estado del sondeo: cuándo se comprobó la rama y si falló. */
function EstadoAutoDeploy({ status }: { status: AutoDeployStatus }) {
  if (status.error) {
    return (
      <p className="mt-2 flex items-start gap-1.5 rounded-lg border border-err/30 bg-err/[.06] px-3 py-2 text-xs text-sub">
        <AlertTriangle size={12} className="mt-0.5 shrink-0 text-err" aria-hidden />
        <span className="leading-relaxed">
          <span className="font-semibold text-err">No se puede consultar la rama</span>
          {status.failingSince ? ` desde ${timeAgo(status.failingSince)}` : ''}: {status.error}. Los push no se despliegan hasta
          que se corrija (token caducado, GitHub App sin acceso al repositorio o rama renombrada).
        </span>
      </p>
    );
  }
  return (
    <p className="mt-2 text-xs text-subtle">
      {status.okAt
        ? `Última comprobación ${timeAgo(status.okAt)}${status.lastSeenSha ? ` · último commit ${status.lastSeenSha.slice(0, 7)}` : ''}.`
        : 'Pendiente de la primera comprobación.'}
    </p>
  );
}

export default function ServiceSettingsTab({
  service,
  projectId,
  autoDeploy = null,
  webhook = null,
  deploy = null,
  onChanged,
  onDeleted,
  onNeedsRedeploy,
  onDirtyChange,
}: {
  service: Service;
  projectId: string;
  /** Estado del sondeo del auto-deploy (solo en servicios de repositorio con él activo). */
  autoDeploy?: AutoDeployStatus | null;
  /** Webhook manual: URL con el dominio del panel y si ya lo cubre la GitHub App. */
  webhook?: ServiceWebhookInfo | null;
  /** Cómo se despliega y se para el servicio según el servidor (`deploy` de GET /api/services/:id). */
  deploy?: ServiceDeployInfo | null;
  onChanged: () => void;
  onDeleted: () => void;
  /** Aviso al panel de que hay cambios guardados que solo surten efecto al redesplegar. */
  onNeedsRedeploy?: () => void;
  /** Avisa al panel de si hay cambios sin guardar, para que pida confirmación al cerrar o cambiar de pestaña. */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const toast = useToast();
  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const isAdmin = me.data?.user?.role === 'admin';
  const isGit = service.type === 'git';
  const isImage = service.type === 'image';
  // Web estática subida a Skyway: un servicio de imagen sin nada de imagen que editar.
  const webSubida = esWebSubida(service);
  const isDb = service.type === 'database';
  const hasDomains = isGit || isImage;
  const cfg = service.config;

  const [baseline, setBaseline] = useState<FormState>(() => formFromService(service));
  const [form, setForm] = useState<FormState>(baseline);
  const [newVolumePath, setNewVolumePath] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  /** DNS automático en Cloudflare de los dominios guardados (solo llega para un administrador con token). */
  const [dnsResults, setDnsResults] = useState<Record<string, DnsAutoResult>>({});
  const queryClient = useQueryClient();

  const dirty = useMemo(() => JSON.stringify(form) !== JSON.stringify(baseline), [form, baseline]);
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  // Si el servicio cambia por fuera (otro usuario, un despliegue que fija el
  // puerto detectado) y aquí no hay nada sin guardar, el formulario se pone al
  // día. Con cambios a medias no se pisa lo que se está escribiendo.
  useEffect(() => {
    if (dirty) return;
    const fresh = formFromService(service);
    if (JSON.stringify(fresh) === JSON.stringify(baseline)) return;
    setBaseline(fresh);
    setForm(fresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service]);

  const sources = useGithubSources(projectId, isGit);
  const hasSources = sources.installations.length > 0 || sources.connectors.length > 0;
  // Cuenta desconectada pero aún referenciada: hay que verlo para poder cambiarla.
  // Solo se da por colgante con las listas ya cargadas; si no, guardar mientras
  // las consultas están en vuelo la borraría sin querer.
  const danglingSource = !sources.isLoading && !sourceStillConnected(form.source, sources);

  // El puerto interno de una base de datos lo fija su plantilla, no el
  // formulario: hay que preguntarlo para poder anunciar la dirección completa.
  const dbTemplates = useQuery({
    queryKey: ['templates'],
    queryFn: () => api.get<{ templates: DbTemplate[] }>('/templates'),
    enabled: isDb,
    staleTime: 300_000,
  });

  /**
   * Dirección del servicio dentro de la red del proyecto: el alias de red es su
   * slug (`runContainer` en `docker/containers.ts`). Se toma de la configuración
   * guardada y no del formulario, porque un puerto a medio escribir todavía no
   * es la dirección por la que se llega.
   */
  const internalPort = isDb
    ? dbTemplates.data?.templates.find((t) => t.key === cfg.template)?.port
    : cfg.port;
  const internalAddress = internalPort ? `${service.slug}:${internalPort}` : service.slug;
  // Sin puerto no hay URL que ofrecer, pero el host sí se puede referenciar.
  const internalReference = `\${{${service.slug}.${internalPort ? 'INTERNAL_URL' : 'INTERNAL_HOST'}}}`;

  const [saved, flashSaved] = useFlash();
  const save = useMutation({
    mutationFn: () => {
      const config: Record<string, unknown> = {
        hostPort: form.hostPort ? Number(form.hostPort) : null,
        cpus: form.cpus ? Number(form.cpus) : null,
        memoryMb: form.memoryMb ? Number(form.memoryMb) : null,
        diskMb: form.diskMb ? Number(form.diskMb) : null,
        alertsMuted: form.alertsMuted,
        // Vacío: la gracia por defecto (o la de Railway). El servidor valida 0–600.
        stopGraceSeconds: form.stopGraceSeconds.trim() === '' ? null : Number(form.stopGraceSeconds),
        ...(!isDb
          ? {
              healthcheckPath: form.healthcheckPath.trim() || null,
              volumes: form.volumePaths.map((p) => ({ containerPath: p })),
              replicas: Math.max(1, Number(form.replicas) || 1),
              deployStrategy: form.deployStrategy,
              stopCommand: form.stopCommand.trim() || null,
              visitas: form.visitas,
              ...(isAdmin && !webSubida ? { extraPorts: puertosParaGuardar(form.extraPorts) } : {}),
              ...(isAdmin ? { analitica: form.analitica ? 'propia' : null, pruebaCookies: form.pruebaCookies, resenasGoogle: form.resenasGoogle } : {}),
            }
          : {}),
      };
      if (isGit) {
        Object.assign(config, {
          // Un id colgante (cuenta desconectada) se limpia al guardar: el servidor lo rechazaría.
          ...sourceToConfig(danglingSource ? NO_SOURCE : form.source),
          repoUrl: form.repoUrl.trim(),
          branch: form.branch.trim() || 'main',
          rootDir: form.rootDir.trim() || null,
          dockerfilePath: form.dockerfilePath.trim() || null,
          builder: form.builder,
          startCmd: form.startCmd.trim() || null,
          buildCmd: form.buildCmd.trim() || null,
          port: Number(form.port) || 3000,
          domains: form.domains,
          dominiosSinPareja: form.sinPareja,
          autoDeploy: form.autoDeploy,
          autoImportEnv: form.autoImportEnv,
        });
      } else if (isImage) {
        Object.assign(config, {
          image: form.image.trim() || cfg.image,
          startCmd: form.startCmd.trim() || null,
          port: form.port ? Number(form.port) : null,
          domains: form.domains,
          dominiosSinPareja: form.sinPareja,
        });
      } else {
        Object.assign(config, { version: form.version.trim() || cfg.version });
      }
      return api.patch<{ service: Service; needsRedeploy: boolean; dns?: DnsAutoResult[] }>(`/services/${service.id}`, {
        name: form.name,
        config,
        // Los dominios de los que parte este formulario: si alguien los ha
        // cambiado mientras tanto, el servidor conserva los actuales (o pide
        // recargar si aquí también se han tocado) y el DNS automático solo
        // se aplica a los que se añaden ahora.
        ...(hasDomains ? { domainsBase: baseline.domains } : {}),
      });
    },
    onSuccess: (data) => {
      setBaseline(form);
      flashSaved();
      toast(data.needsRedeploy ? 'Cambios guardados. Es necesario volver a desplegar para aplicarlos.' : 'Cambios guardados y aplicados.', 'ok');
      const aviso = avisoDns(data.dns);
      if (aviso && data.dns) {
        toast(aviso.message, aviso.kind);
        setDnsResults((prev) => ({ ...prev, ...Object.fromEntries(data.dns!.map((r) => [r.domain, r])) }));
        // Un registro recién creado: que la comprobación del DNS no espere a caducar.
        for (const r of data.dns) if (r.action === 'created') queryClient.invalidateQueries({ queryKey: ['domainCheck', r.domain] });
      }
      if (data.needsRedeploy) onNeedsRedeploy?.();
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Reintento del DNS automático de un dominio ya guardado (solo llega a
  // mostrarse a un administrador, que es quien recibe resultados de DNS).
  const retryDns = useMutation({
    mutationFn: (domain: string) => api.post<{ dns: DnsAutoResult[] }>(`/services/${service.id}/cloudflare-dns`, { domain }),
    onSuccess: (data) => {
      const aviso = avisoDns(data.dns);
      if (aviso) toast(aviso.message, aviso.kind);
      setDnsResults((prev) => ({ ...prev, ...Object.fromEntries(data.dns.map((r) => [r.domain, r])) }));
      for (const r of data.dns) if (r.action === 'created') queryClient.invalidateQueries({ queryKey: ['domainCheck', r.domain] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // «Activar proxy en Cloudflare» o «Desactivar proxy en Cloudflare» de un
  // dominio guardado (solo administrador). La respuesta trae el DNS
  // comprobado de nuevo: la fila se actualiza con él.
  const proxyCloudflare = useMutation({
    mutationFn: ({ domain, proxied }: { domain: string; proxied: boolean }) =>
      api.post<CloudflareProxyResult>(`/services/${service.id}/cloudflare-proxy`, { domain, proxied }),
    onSuccess: (data) => {
      toast(data.result.message, 'ok');
      queryClient.setQueryData(['domainCheck', data.result.domain], { check: data.check });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Borra el servicio con todos sus datos: la API exige su nombre como confirmación.
  const remove = useMutation({
    mutationFn: () =>
      api.del<{ ok: boolean; warnings: string[] }>(`/services/${service.id}?confirm=${encodeURIComponent(service.name)}`),
    onSuccess: (res) => {
      const avisos = res?.warnings ?? [];
      if (avisos.length > 0) {
        // Sin cierre automático; el texto queda además en la auditoría.
        toast(
          `Servicio eliminado, pero no se ha podido retirar todo: ${avisos.join(' · ')} ${
            isAdmin
              ? 'Los avisos quedan en Seguridad → Auditoría; los volúmenes que no use ningún contenedor se eliminan en Ajustes → Datos sin proyecto.'
              : 'Notifícalo a la administración del servidor para que lo retire.'
          }`,
          'info',
          { persist: true },
        );
      } else {
        toast('Servicio y datos eliminados.', 'ok');
      }
      onDeleted();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const addVolume = () => {
    const p = newVolumePath.trim();
    if (p.startsWith('/') && !form.volumePaths.includes(p)) {
      set('volumePaths', [...form.volumePaths, p]);
      setNewVolumePath('');
    }
  };

  // La del servidor lleva el dominio del panel: la del navegador puede ser el
  // túnel SSH (localhost), que GitHub no alcanza.
  const webhookUrl = webhook?.url ?? `${window.location.origin}/api/webhooks/github/${service.id}`;
  // Rutas que la imagen guarda con VOLUME y no tienen volumen: se pierden en cada despliegue.
  const volumenesSinMontar = (cfg.imageVolumes ?? []).filter((p) => !form.volumePaths.includes(p));
  const replicasN = Number(form.replicas) || 1;

  // Estrategia con lo que hay en el formulario, con la misma regla que el
  // servidor (`estrategiaDespliegue`): así «Automático — ahora: …» y los avisos
  // de réplicas cambian en cuanto se quita un dominio o se añade un volumen,
  // antes de guardar. Que otro servicio lo llame por la red interna, el
  // healthcheck del repositorio y las bibliotecas de Telegram o Discord solo los
  // sabe el servidor (`deploy`). Un servicio de imagen sin puerto no tiene
  // router ni sonda: su dominio o su healthcheck no le llevan tráfico.
  const conPuertoPublico = form.hostPort.trim() !== '' || puertosParaGuardar(form.extraPorts).length > 0;
  const conEstado = form.volumePaths.length > 0 || conPuertoPublico;
  const sinPuerto = isImage && form.port.trim() === '';
  const conDominio = !sinPuerto && form.domains.length > 0;
  const healthcheckRepo = deploy?.repoHealthcheckPath ?? null;
  const conHealthcheck = !sinPuerto && (form.healthcheckPath.trim() !== '' || !!healthcheckRepo);
  const sinTrafico = !conDominio && !conHealthcheck && !deploy?.calledByOthers;
  // Bibliotecas de Telegram o Discord detectadas en el repositorio: sin
  // dominio, el bot va a «una sola copia» aunque tenga healthcheck o lo llamen.
  const bibliotecasBot = deploy?.botLibraries ?? [];
  const botSinDominio = !conDominio && bibliotecasBot.length > 0;
  const automatica: 'recreate' | 'overlap' = botSinDominio || sinTrafico ? 'recreate' : 'overlap';
  const efectiva: 'recreate' | 'overlap' =
    isDb || conEstado ? 'recreate' : form.deployStrategy === 'auto' ? automatica : form.deployStrategy;

  return (
    <>
      <div className="flex flex-col gap-3.5 p-4 pb-0 sm:px-5">
        <SectionCard
          icon={<ModuleLogo kind={moduleKind(service)} size={14} />}
          iconClass="text-txt"
          title="General"
          description={webSubida ? 'Nombre de la web' : 'Origen, compilación e inicio del servicio'}
        >
          <div className="flex flex-col gap-3">
            <Field label="Nombre">
              <input className="input" value={form.name} onChange={(e) => set('name', e.target.value)} />
            </Field>

            {isGit ? (
              <>
                <Field label="Repositorio">
                  <input
                    className="input font-mono sm:text-xs"
                    value={form.repoUrl}
                    onChange={(e) => set('repoUrl', e.target.value)}
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  {/* Solo cuando cambia algo: el repo guardado ya se sabe que clona (o no) por sus despliegues. */}
                  <RepoAccessHint
                    source={danglingSource ? NO_SOURCE : form.source}
                    repo={form.repoUrl}
                    projectId={projectId}
                    enabled={dirty && (form.repoUrl !== baseline.repoUrl || form.source !== baseline.source)}
                  />
                </Field>
                {(hasSources || danglingSource) && (
                  <Field
                    label="Cuenta de GitHub para clonar"
                    hint="Cuenta conectada al proyecto (App o token), o el token global del servidor"
                    error={
                      danglingSource
                        ? 'La cuenta asociada a este servicio ya no está conectada. Se usará el token global hasta que se seleccione otra.'
                        : null
                    }
                  >
                    <GithubSourceSelect
                      sources={sources}
                      value={danglingSource ? NO_SOURCE : form.source}
                      onChange={(next) => set('source', next)}
                    />
                  </Field>
                )}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <Field label="Rama">
                    <input className="input" value={form.branch} onChange={(e) => set('branch', e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
                  </Field>
                  <Field label="Puerto interno">
                    <input className="input tnum" type="number" inputMode="numeric" value={form.port} onChange={(e) => set('port', e.target.value)} />
                  </Field>
                </div>
                <Avanzado resumen="Directorio, Dockerfile, constructor, comandos y healthcheck">
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <Field
                      label="Directorio raíz"
                      hint={avisoRootDir(form.rootDir)?.hint ?? 'Vacío: raíz del repositorio'}
                      error={avisoRootDir(form.rootDir)?.error}
                    >
                      <input className="input" placeholder="apps/api" value={form.rootDir} onChange={(e) => set('rootDir', e.target.value)} />
                    </Field>
                    <Field label="Dockerfile" hint="Vacío: Dockerfile">
                      <input className="input" placeholder="Dockerfile" value={form.dockerfilePath} onChange={(e) => set('dockerfilePath', e.target.value)} />
                    </Field>
                  </div>
                  <Field
                    label="Constructor"
                    hint={
                      form.builder === 'static'
                        ? 'Se publica la carpeta sin compilar.'
                        : 'Automático: Dockerfile si existe; en caso contrario, Nixpacks.'
                    }
                  >
                    <select className="input" value={form.builder} onChange={(e) => set('builder', e.target.value as FormState['builder'])}>
                      <option value="auto">Automático (recomendado)</option>
                      <option value="dockerfile">Dockerfile del repositorio</option>
                      <option value="nixpacks">Nixpacks</option>
                      <option value="static">Web estática (sin compilar)</option>
                    </select>
                  </Field>
                  <Field label="Comando de arranque" hint="Opcional. Sobrescribe el CMD de la imagen.">
                    <input
                      className="input font-mono text-xs"
                      value={form.startCmd}
                      onChange={(e) => set('startCmd', e.target.value)}
                      placeholder="npm run start"
                    />
                  </Field>
                  <Field label="Comando de compilación" hint="Solo se aplica sin Dockerfile (Nixpacks); con Dockerfile prevalece el Dockerfile.">
                    <input
                      className="input font-mono text-xs"
                      value={form.buildCmd}
                      onChange={(e) => set('buildCmd', e.target.value)}
                      placeholder="npm run build"
                    />
                  </Field>
                  <Field
                    label="Ruta de healthcheck"
                    hint="Opcional, por ejemplo /health. La versión nueva solo sustituye a la anterior si responde 2xx."
                  >
                    <input
                      className="input font-mono text-xs"
                      value={form.healthcheckPath}
                      onChange={(e) => set('healthcheckPath', e.target.value)}
                      placeholder="/health"
                    />
                  </Field>
                </Avanzado>
              </>
            ) : webSubida ? (
              <p className="rounded-lg border border-line bg-surface px-3 py-2.5 text-xs leading-relaxed text-sub">
                Web estática. El contenido y sus opciones están en la pestaña «Web».
              </p>
            ) : isImage ? (
              <>
                <Field label="Imagen" hint="Al cambiarla es necesario volver a desplegar">
                  <input className="input font-mono text-xs" value={form.image} onChange={(e) => set('image', e.target.value)} />
                </Field>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <Field label="Puerto interno" hint="Vacío: sin HTTP">
                    <input className="input tnum" type="number" inputMode="numeric" value={form.port} onChange={(e) => set('port', e.target.value)} />
                  </Field>
                  <Field label="Comando de arranque" hint="Opcional">
                    <input className="input font-mono text-xs" value={form.startCmd} onChange={(e) => set('startCmd', e.target.value)} />
                  </Field>
                </div>
                <Field label="Ruta de healthcheck" hint="Opcional, por ejemplo /healthz. Activa despliegues validados con reversión automática.">
                  <input
                    className="input font-mono text-xs"
                    value={form.healthcheckPath}
                    onChange={(e) => set('healthcheckPath', e.target.value)}
                    placeholder="/healthz"
                  />
                </Field>
              </>
            ) : (
              <Field label="Versión de la imagen" hint={`Imagen: ${cfg.template}`}>
                <input className="input font-mono text-xs" value={form.version} onChange={(e) => set('version', e.target.value)} />
              </Field>
            )}
          </div>
        </SectionCard>

        {esWebDeRepositorio(service) && (
          <SectionCard
            icon={<ModuleLogo kind="html5" size={14} />}
            iconClass="text-txt"
            title="Opciones de la web"
            description="Direcciones y acceso"
          >
            <OpcionesWeb
              service={service}
              onSaved={() => {
                onChanged();
                onNeedsRedeploy?.();
              }}
            />
          </SectionCard>
        )}

        {!isDb && form.domains.length > 0 && (
          <SectionCard icon={<BarChart3 size={14} aria-hidden />} iconClass="text-txt" title="Visitas">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5">
              <input
                type="checkbox"
                checked={form.visitas}
                onChange={(e) => set('visitas', e.target.checked)}
                className="mt-0.5 h-[0.9375rem] w-[0.9375rem] shrink-0 accent-acc max-sm:h-4 max-sm:w-4"
              />
              <span className="text-sm">
                <span className="font-medium">Recuento de visitas</span>
                <span className="mt-1 block text-xs leading-relaxed text-subtle">
                  Se cuentan en el servidor, sin cookies y sin guardar la IP. El cliente las consulta en su Área de clientes cuando ha
                  aceptado el contrato de encargo.
                </span>
              </span>
            </label>
            {isAdmin && form.visitas && (
              <label className="mt-2 flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={form.analitica}
                  onChange={(e) => set('analitica', e.target.checked)}
                  className="mt-0.5 h-[0.9375rem] w-[0.9375rem] shrink-0 accent-acc max-sm:h-4 max-sm:w-4"
                />
                <span className="text-sm">
                  <span className="font-medium">Analítica completa, con aviso de cookies</span>
                  <span className="mt-1 block text-xs leading-relaxed text-subtle">
                    Visitantes únicos y recorridos, con cookies aceptadas. Solo para webs propias: la web tiene que cargar el
                    programa de medición y publicar su política de cookies. Se aplica sin desplegar.
                  </span>
                </span>
              </label>
            )}
            {isAdmin && (
              <label className="mt-2 flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={form.pruebaCookies}
                  onChange={(e) => set('pruebaCookies', e.target.checked)}
                  className="mt-0.5 h-[0.9375rem] w-[0.9375rem] shrink-0 accent-acc max-sm:h-4 max-sm:w-4"
                />
                <span className="text-sm">
                  <span className="font-medium">Registro del permiso de cookies</span>
                  <span className="mt-1 block text-xs leading-relaxed text-subtle">
                    Para webs con mapas, vídeos o reseñas de otras empresas. Guarda la fecha y las opciones que acepta cada visitante, sin
                    la IP. La web tiene que mostrar el aviso de cookies. Se aplica sin desplegar.
                  </span>
                </span>
              </label>
            )}
          </SectionCard>
        )}

        {!isDb && isAdmin && form.domains.length > 0 && (
          <SectionCard icon={<Star size={14} aria-hidden />} iconClass="text-txt" title="Reseñas de Google">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5">
              <input
                type="checkbox"
                checked={form.resenasGoogle}
                onChange={(e) => set('resenasGoogle', e.target.checked)}
                className="mt-0.5 h-[0.9375rem] w-[0.9375rem] shrink-0 accent-acc max-sm:h-4 max-sm:w-4"
              />
              <span className="text-sm">
                <span className="font-medium">Mostrar las reseñas en la web</span>
                <span className="mt-1 block text-xs leading-relaxed text-subtle">
                  El cliente elige su negocio en el Área de clientes. No se activan en salud, abogacía ni notarías.
                </span>
              </span>
            </label>
          </SectionCard>
        )}

        {isGit && (
          <SectionCard icon={<ModuleLogo kind="github" size={14} />} iconClass="text-txt" title="Despliegue automático">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5">
              <input
                type="checkbox"
                checked={form.autoDeploy}
                onChange={(e) => set('autoDeploy', e.target.checked)}
                className="mt-0.5 h-[0.9375rem] w-[0.9375rem] shrink-0 accent-acc max-sm:h-4 max-sm:w-4"
              />
              <span className="text-sm">
                <span className="font-medium">Desplegar automáticamente al hacer push a <span className="font-mono">{form.branch}</span></span>
                <span className="mt-1 block text-xs leading-relaxed text-subtle">
                  Al instante con la GitHub App; si no, la rama se comprueba cada{' '}
                  {autoDeploy && autoDeploy.pollSeconds !== 60 ? `${autoDeploy.pollSeconds} segundos` : 'minuto'}. Si está desactivado,
                  ningún push inicia un despliegue.
                </span>
              </span>
            </label>
            {autoDeploy && form.autoDeploy && cfg.autoDeploy !== false && <EstadoAutoDeploy status={autoDeploy} />}

            {webhook?.coveredByApp ? (
              <p className="mt-2.5 text-xs leading-relaxed text-subtle">
                Este repositorio ya recibe los push por la GitHub App. No añadas también un webhook: cada push llegaría dos veces.
              </p>
            ) : (
              <details className="group mt-2.5">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs text-subtle transition-colors hover:text-sub">
                  <ChevronRight size={12} className="shrink-0 text-subtle transition-transform group-open:rotate-90" />
                  Despliegue inmediato: configurar el webhook de GitHub
                </summary>
                <div className="details-body mt-2 flex flex-col gap-2 text-xs">
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2">
                    <span className="shrink-0 text-subtle">URL</span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-mono text-xs">{webhookUrl}</span>
                      <CopyButton value={webhookUrl} />
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2">
                    <span className="text-subtle">Secreto</span>
                    <span className="flex items-center gap-1.5">
                      <span className="font-mono text-xs">••••••••••••</span>
                      <CopyButton value={cfg.webhookSecret ?? ''} />
                    </span>
                  </div>
                  <ol className="list-decimal space-y-1 pl-5 text-xs text-subtle">
                    <li>
                      En el repositorio: <span className="font-mono">Settings → Webhooks → Add webhook</span>.
                    </li>
                    <li>
                      Introduce la URL y el secreto; tipo de contenido <span className="font-mono">application/json</span>.
                    </li>
                    <li>
                      Evento: solo <span className="font-mono">push</span>.
                    </li>
                  </ol>
                </div>
              </details>
            )}
          </SectionCard>
        )}

        {isGit && (
          <SectionCard icon={<FileText size={14} />} iconClass="text-sub" title="Variables del repositorio">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5">
              <input
                type="checkbox"
                checked={form.autoImportEnv}
                onChange={(e) => set('autoImportEnv', e.target.checked)}
                className="mt-0.5 h-[0.9375rem] w-[0.9375rem] shrink-0 accent-acc max-sm:h-4 max-sm:w-4"
              />
              <span className="text-sm">
                <span className="font-medium">Importar las variables del .env del repositorio al desplegar</span>
                <span className="mt-1 block text-xs leading-relaxed text-subtle">
                  Crea las que falten, a partir de <span className="font-mono">.env.example</span>, <span className="font-mono">.env</span> y
                  similares, sin cambiar las existentes. Las que no tienen valor se indican en «Variables».
                </span>
              </span>
            </label>
          </SectionCard>
        )}

        {hasDomains && (
          <SectionCard icon={<Globe size={14} />} iconClass="text-info" title="Dominios">
            {/* Se mira form.port y no cfg.port a propósito: el aviso tiene que salir
                en cuanto se vacía el puerto, antes de guardar, que es cuando
                todavía se puede uno echar atrás. Es la contrapartida del «vacío =
                sin HTTP» del campo de arriba, que invita a dejarlo en blanco sin
                contar que eso deja el dominio de adorno. */}
            {isImage && form.domains.length > 0 && !form.port.trim() && (
              <p className="mb-3 rounded-lg border border-warn/30 bg-warn/[.06] px-3 py-2 text-xs text-warn">
                Sin puerto interno el dominio no funciona: responderá 404 con un certificado que no le corresponde. Indica
                el puerto de escucha en el campo anterior o retira el dominio si el servicio no atiende HTTP.
              </p>
            )}
            <DomainsEditor
              domains={form.domains}
              sinPareja={form.sinPareja}
              onChange={(domains, sinPareja) => setForm((f) => ({ ...f, domains, sinPareja }))}
              slug={service.slug}
              dnsResults={dnsResults}
              onRetryDns={(d) => retryDns.mutate(d)}
              retryingDns={retryDns.isPending ? retryDns.variables : null}
              guardados={baseline.domains}
              onCambiarProxy={isAdmin ? (domain, proxied) => proxyCloudflare.mutate({ domain, proxied }) : undefined}
              cambiandoProxy={proxyCloudflare.isPending ? proxyCloudflare.variables?.domain : null}
              serviceId={service.id}
              onDnsResult={(r) => setDnsResults((prev) => ({ ...prev, [r.domain]: r }))}
            />
          </SectionCard>
        )}

        <SectionCard
          icon={<Network size={14} />}
          iconClass="text-ok"
          title="Dirección interna"
          description="Dirección por la que acceden los demás servicios del proyecto sin salir a Internet"
        >
          <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-mono text-xs">{internalAddress}</span>
              <CopyButton value={internalAddress} />
            </span>
            {!internalPort && <span className="shrink-0 text-xs text-subtle">Sin puerto HTTP</span>}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-subtle">
            Utiliza esta dirección en las variables de los demás servicios del proyecto: el dominio público enruta el tráfico a través de Internet.
          </p>
          {/* La referencia, mejor que la dirección literal: si cambia el puerto,
              la referencia se actualiza sola y el «api:3000» pegado a mano no.
              Una base de datos ya exporta su URL de motor, así que a ella no se
              le ofrece. */}
          {!isDb && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-subtle">
              <span>Desde otro servicio, como referencia:</span>
              <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-dashed border-acc/40 px-1.5 py-0.5 font-mono text-acc-soft">
                <span className="min-w-0 break-all">{internalReference}</span>
                <CopyButton value={internalReference} />
              </span>
            </div>
          )}
          {/* El puerto público es la otra cara de la misma pregunta —por dónde se
              llega al servicio—, así que vive aquí y no entre los límites de CPU y RAM. */}
          {/* Publicar un puerto del servidor se salta Traefik y el cortafuegos:
              solo lo decide un administrador (el servidor rechaza el cambio). */}
          {isAdmin ? (
            <div className="mt-3 grid grid-cols-2 gap-2.5">
              <Field label="Puerto público" hint="Vacío: solo red interna">
                <input className="input tnum" type="number" inputMode="numeric" placeholder={isGit ? '8080' : '5432'} value={form.hostPort} onChange={(e) => set('hostPort', e.target.value)} />
              </Field>
            </div>
          ) : (
            form.hostPort && (
              <p className="mt-3 text-xs text-subtle">
                Puerto público <span className="tnum font-mono">{form.hostPort}</span>, configurado por el administrador.
              </p>
            )
          )}
          {!isDb && !webSubida && (isAdmin || form.extraPorts.length > 0) && (
            <PuertosAdicionales puertos={form.extraPorts} onChange={isAdmin ? (p) => set('extraPorts', p) : undefined} />
          )}
        </SectionCard>

        <SectionCard
          icon={<Share2 size={14} />}
          iconClass="text-acc-soft"
          title="Compartir con otros proyectos"
          description="El servicio también es accesible desde la red privada de los proyectos marcados"
        >
          <CompartirServicio serviceId={service.id} />
        </SectionCard>

        <SectionCard
          icon={<Cpu size={14} />}
          iconClass="text-acc-soft"
          title="Recursos"
          description="Los límites se aplican de inmediato, sin reiniciar el servicio"
        >
          <div className={cx('grid gap-2.5 grid-cols-2', isDb ? 'sm:grid-cols-3' : 'sm:grid-cols-4')}>
            <Field label="CPU" hint={cfg.limitesAuto?.cpu ? 'Asignado por Skyway al aplicar el tope de la cuenta. Se puede cambiar.' : 'Vacío: sin límite (no se admite en cuentas con tope)'}>
              <input className="input tnum" type="number" inputMode="decimal" step="0.1" min="0.1" placeholder="1.5" value={form.cpus} onChange={(e) => set('cpus', e.target.value)} />
            </Field>
            <Field label="RAM (MB)" hint={cfg.limitesAuto?.memory ? 'Asignado por Skyway al aplicar el tope de la cuenta. Se puede cambiar.' : 'Vacío: sin límite (no se admite en cuentas con tope)'}>
              <input className="input tnum" type="number" inputMode="numeric" min="32" placeholder="512" value={form.memoryMb} onChange={(e) => set('memoryMb', e.target.value)} />
            </Field>
            <Field label="Disco (MB)" hint="No limita el uso: genera un aviso al superarlo.">
              <input className="input tnum" type="number" inputMode="numeric" min="64" placeholder="2048" value={form.diskMb} onChange={(e) => set('diskMb', e.target.value)} />
            </Field>
            {!isDb && (
              <Field label="Réplicas" hint="Instancias con balanceo de carga">
                <input className="input tnum" type="number" inputMode="numeric" min="1" max="10" value={form.replicas} onChange={(e) => set('replicas', e.target.value)} />
              </Field>
            )}
          </div>
          {!isDb && replicasN > 1 && (botSinDominio || sinTrafico) && (
            <p className="mt-2.5 flex items-start gap-1.5 rounded-lg border border-warn/35 bg-warn/[.06] px-3 py-2.5 text-xs text-sub">
              <AlertTriangle size={12} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              {botSinDominio ? (
                <span className="leading-relaxed">
                  El repositorio usa una biblioteca de bots de Telegram o Discord. Un bot que solicita actualizaciones (polling) o se conecta al
                  gateway de Discord solo admite una copia en marcha. Vuelve a 1 réplica.
                </span>
              ) : (
                <span className="leading-relaxed">
                  Este servicio no recibe tráfico (sin dominio, healthcheck ni llamadas de otros servicios). Un bot de polling (Telegram,
                  Discord…) solo admite una copia en marcha; un worker tiene que repartir el trabajo con{' '}
                  <span className="font-mono">SKYWAY_REPLICA</span> y <span className="font-mono">SKYWAY_REPLICAS</span> o usar una cola.
                </span>
              )}
            </p>
          )}
          {!isDb && replicasN > 1 && (
            <p className="mt-2.5 rounded-lg border border-acc/30 bg-acc/[.08] px-3 py-2.5 text-xs text-sub">
              {efectiva === 'overlap'
                ? `Con ${replicasN} réplicas, el tráfico se reparte y siempre queda una en servicio al desplegar. `
                : 'Con una sola copia, todas las réplicas se detienen antes de iniciar las nuevas. '}
              Requiere un servicio <strong className="text-txt">sin volúmenes ni puerto público</strong>
              {conEstado && (
                <span className="text-err"> (esta condición no se cumple actualmente: retíralos antes de guardar)</span>
              )}
              .
            </p>
          )}
          {/* En móvil el rótulo entero es el objetivo táctil: 40 px de alto, no los 15 de la casilla. */}
          <label className="mt-3 flex cursor-pointer items-center gap-2 text-sm text-sub max-sm:min-h-10">
            <input
              type="checkbox"
              checked={form.alertsMuted}
              onChange={(e) => set('alertsMuted', e.target.checked)}
              className="h-[0.9375rem] w-[0.9375rem] accent-acc max-sm:h-4 max-sm:w-4"
            />
            Silenciar alertas de este servicio
          </label>
        </SectionCard>

        {!isDb && !webSubida && (
          <SectionCard
            icon={<HardDrive size={14} />}
            iconClass="text-warn"
            title="Volúmenes persistentes"
            description="Rutas cuyo contenido se conserva entre despliegues"
          >
            <div className="flex flex-col gap-2">
              {volumenesSinMontar.map((p) => (
                <div key={`imagen:${p}`} className="flex flex-col gap-2 rounded-lg border border-warn/35 bg-warn/[.06] px-3 py-2 text-xs sm:flex-row sm:items-center">
                  <span className="flex min-w-0 flex-1 items-start gap-1.5 text-sub">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0 text-warn" aria-hidden />
                    <span className="leading-relaxed">
                      La imagen guarda datos en <span className="font-mono text-txt">{p}</span> sin volumen: se reinician en cada
                      despliegue. Al añadirlo, los datos actuales del contenedor no se copian.
                    </span>
                  </span>
                  <Button size="sm" variant="secondary" className="shrink-0" onClick={() => set('volumePaths', [...form.volumePaths, p])}>
                    <Plus size={12} /> Añadir volumen
                  </Button>
                </div>
              ))}
              {form.volumePaths.map((p) => (
                <div key={p} className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2 max-sm:py-1">
                  <span className="min-w-0 truncate font-mono text-xs">{p}</span>
                  <button
                    onClick={() => set('volumePaths', form.volumePaths.filter((x) => x !== p))}
                    className="press shrink-0 rounded p-0.5 text-subtle transition-colors hover:text-err max-sm:p-2"
                    title="Retirar"
                    aria-label={`Retirar el volumen ${p}`}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
              <div className="flex gap-2">
                <input
                  className="input min-w-0 flex-1 font-mono sm:text-xs"
                  placeholder="/app/uploads"
                  value={newVolumePath}
                  onChange={(e) => setNewVolumePath(e.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addVolume();
                    }
                  }}
                />
                <Button size="sm" variant="secondary" className="h-campo" onClick={addVolume} aria-label="Añadir volumen">
                  <Plus size={13} />
                </Button>
              </div>
              <p className="text-xs text-subtle">
                Con volúmenes, el despliegue implica una breve interrupción. Retirar una ruta no elimina los datos.
              </p>
            </div>
          </SectionCard>
        )}

        <SectionCard
          icon={<Power size={14} />}
          iconClass="text-sub"
          title="Despliegue y parada"
          description={
            isDb
              ? 'Detención de la base de datos al desplegar, detener o reiniciar'
              : 'Sustitución de la versión en marcha y detención de cada copia'
          }
        >
          <div className="flex flex-col gap-3">
            {!isDb && (
              <Field
                label="Al desplegar"
                hint={
                  conEstado
                    ? 'Con volúmenes o puerto público, la versión anterior siempre se detiene antes de iniciar la nueva.'
                    : form.deployStrategy === 'auto'
                      ? `${ESTRATEGIA[efectiva].descripcion} ${
                          botSinDominio
                            ? `Se aplica porque el repositorio usa una biblioteca de bots de Telegram o Discord (${bibliotecasBot.join(', ')}) y el servicio no tiene dominio: dos copias del bot a la vez entran en conflicto.${
                                conHealthcheck || deploy?.calledByOthers
                                  ? ' Mientras se detiene la versión anterior y se inicia la nueva, su healthcheck y las llamadas de otros servicios no reciben respuesta. Si el bot recibe webhooks a través de otro servicio, elige «Sin corte».'
                                  : ''
                              }`
                            : sinTrafico
                              ? 'Se aplica porque el servicio no tiene dominio, ruta de healthcheck (en Ajustes o en el repositorio) ni llamadas de otros servicios. Las llamadas escritas en el código o la configuración de otro servicio no se detectan: si las hay, elige «Sin corte».'
                              : bibliotecasBot.length > 0
                                ? 'Se aplica por su dominio, pero el repositorio usa una biblioteca de bots: si el bot solicita actualizaciones (polling) en vez de recibir webhooks, elige «Una sola copia», porque con dos copias recibe un error 409.'
                                : `Se aplica porque el servicio recibe tráfico (dominio, healthcheck o llamadas de otros servicios).${
                                    healthcheckRepo && form.healthcheckPath.trim() === '' && !conDominio && !deploy?.calledByOthers
                                      ? ` La ruta de healthcheck es la del repositorio (${healthcheckRepo}).`
                                      : ''
                                  }`
                        }`
                      : ESTRATEGIA[efectiva].descripcion
                }
              >
                <select
                  className="input"
                  value={conEstado ? 'recreate' : form.deployStrategy}
                  disabled={conEstado}
                  onChange={(e) => set('deployStrategy', e.target.value as FormState['deployStrategy'])}
                >
                  <option value="auto">Automático (recomendado) — ahora: {ESTRATEGIA[automatica].nombre}</option>
                  <option value="recreate">{ESTRATEGIA.recreate.nombre}</option>
                  <option value="overlap">{ESTRATEGIA.overlap.nombre}</option>
                </select>
              </Field>
            )}
            {/* Uno debajo de otro: la ayuda de la gracia lleva un nombre de variable
                largo que en media columna no cabe y desbordaría en un drawer estrecho. */}
            <div className="flex flex-col gap-3">
              <Field
                label="Gracia de parada (s)"
                hint={
                  isDb
                    ? 'SIGTERM y, si el motor no termina en este plazo, SIGKILL. De 10 a 600; vacío: 30 s.'
                    : 'SIGTERM y, si el proceso no termina en este plazo, SIGKILL. Vacío: 30 s o RAILWAY_DEPLOYMENT_DRAINING_SECONDS.'
                }
              >
                <input
                  className="input tnum"
                  type="number"
                  inputMode="numeric"
                  min={isDb ? '10' : '0'}
                  max="600"
                  // Lo que se aplicaría con el campo vacío: si la gracia viene del
                  // propio servicio, el servidor no dice cuál sería sin ella.
                  placeholder={String(deploy && deploy.stopGraceSource !== 'servicio' ? deploy.stopGraceSeconds : 30)}
                  value={form.stopGraceSeconds}
                  onChange={(e) => set('stopGraceSeconds', e.target.value)}
                />
              </Field>
              {!isDb && (
                <Field
                  label="Comando al parar"
                  hint={
                    'Opcional. Se ejecuta dentro del contenedor antes del SIGTERM, con el mismo plazo. Usa las variables del servicio ($VARIABLE) en vez de escribir secretos.' +
                    (efectiva === 'overlap' && form.stopCommand.trim() !== ''
                      ? ' Con «Sin corte», el de la versión anterior se ejecuta cuando la nueva ya está en servicio (en la copia de validación no se ejecuta): no lo uses para deshacer lo que la nueva registra al iniciarse, como el webhook de un bot; para eso, elige «Una sola copia».'
                      : '')
                  }
                >
                  <input
                    className="input font-mono text-xs"
                    value={form.stopCommand}
                    onChange={(e) => set('stopCommand', e.target.value)}
                    maxLength={1000}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </Field>
              )}
            </div>
          </div>
        </SectionCard>

        {/*
          * Sin fondo rojo permanente: un panel de alarma que está siempre
          * puesto deja de avisar de nada. El borde marca el límite y el color
          * de verdad lo llevan el botón y su confirmación.
          */}
        <section className="mb-3.5 rounded-xl border border-err/30 bg-bg p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-err">Zona de peligro</h3>
            <Button variant="danger" size="sm" onClick={() => setDeleteOpen(true)}>
              Eliminar servicio
            </Button>
          </div>
        </section>
      </div>

      <EditorBar
        dirty={dirty}
        saving={save.isPending}
        saved={saved}
        onSave={() => save.mutate()}
        onDiscard={() => setForm(baseline)}
      />

      <ConfirmModal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => remove.mutate()}
        loading={remove.isPending}
        title={`Eliminar «${service.name}»`}
        message={
          isDb
            ? 'Se eliminarán el servicio, su volumen con los datos de la base de datos y sus copias de seguridad guardadas en el servidor. Esta acción no se puede deshacer.'
            : 'Se eliminarán el servicio, sus contenedores, sus volúmenes de datos (salvo los que comparta con otro servicio) y sus imágenes compiladas. Esta acción no se puede deshacer.'
        }
        typeToConfirm={service.name}
        typeToConfirmAlso={[service.slug]}
      />
    </>
  );
}
