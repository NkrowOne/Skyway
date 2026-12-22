import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ChevronRight, ExternalLink, Loader2 } from 'lucide-react';
import { api } from '../api';
import { useDebounced } from '../hooks';
import {
  DbTemplate,
  Deployment,
  DnsAutoResult,
  EnvAdvice,
  GithubRepo,
  IntegrationPlan,
  PlanApplyResult,
  RailwayTemplatePlan,
  Service,
  Stack,
} from '../types';
import { avisoRootDir, cx } from '../utils';
import {
  GithubRepoPicker,
  GithubSource,
  GithubSourceSelect,
  NO_SOURCE,
  RepoAccessHint,
  encodeSource,
  useGithubBranches,
  useGithubSources,
} from './GithubSource';
import { avisoDns } from './DnsAutoResult';
import { IntegrationPlanView, mailConfirmation, planHasContent } from './IntegrationPlan';
import { ModuleKind, ModuleLogo, isModuleKind, moduleFg, moduleKind } from './ModuleIcon';
import { Button, Field, Modal, Spinner, useToast } from './ui';
import NuevaWebEstatica from './web-estatica/NuevaWebEstatica';

/** Los logos reales de lo que vas a desplegar: informan, no decoran. */
function LogoRow({ kinds, size = 20 }: { kinds: ModuleKind[]; size?: number }) {
  return (
    <span className="flex h-8 items-center gap-2.5">
      {kinds.map((k) => (
        <span key={k} style={{ color: moduleFg(k) }}>
          <ModuleLogo kind={k} size={size} />
        </span>
      ))}
    </span>
  );
}

type Step = 'pick' | 'git' | 'database' | 'image' | 'stack' | 'static';

/**
 * Lo que casi nadie toca al crear (puerto, directorio raíz) va plegado: en la
 * fila con la rama y el nombre hacía parecer que había que rellenarlo, y el
 * primer despliegue ya lo detecta solo.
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

/** Logo real por plantilla de BD (las no mapeadas caen en genérico). */
const TEMPLATE_KIND: Record<string, ModuleKind> = {
  postgres: 'postgres',
  redis: 'redis',
  mysql: 'mysql',
  mongo: 'mongo',
  minio: 'minio',
};

/**
 * El catálogo de pilas manda claves de logo como texto. Una clave que este
 * bundle no conozca (servidor más nuevo que la web) no puede reventar la
 * página: cae en el icono genérico.
 */
const asKind = (icon: string): ModuleKind => (isModuleKind(icon) ? icon : 'generic');

/** Misma normalización que hace el servidor, para que la vista previa no mienta. */
const slugPreview = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');

export default function NewServiceModal({
  open,
  onClose,
  projectId,
  onCreated,
  onStackCreated,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  onCreated: (serviceId: string) => void;
  onStackCreated?: () => void;
}) {
  const toast = useToast();
  const [step, setStep] = useState<Step>('pick');
  const [name, setName] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [branch, setBranch] = useState('main');
  // Vacío a propósito: si no se toca, el primer despliegue lo detecta del EXPOSE
  // de la imagen. Precargar «3000» hacía imposible NO elegir puerto.
  const [port, setPort] = useState('');
  const [rootDir, setRootDir] = useState('');
  const [template, setTemplate] = useState<string | null>(null);
  const [image, setImage] = useState('');
  const [imagePort, setImagePort] = useState('');
  const [source, setSource] = useState<GithubSource>(NO_SOURCE);
  const [repoFilter, setRepoFilter] = useState('');
  const [stackKey, setStackKey] = useState<string | null>(null);
  const [tplInput, setTplInput] = useState('');
  const [tplPlan, setTplPlan] = useState<RailwayTemplatePlan | null>(null);
  const [stackPrefix, setStackPrefix] = useState('');
  const [stackDomain, setStackDomain] = useState('');
  // Recursos del plan que se omiten (un motor, `mail` o `empty`); vacío = todo.
  const [planSkip, setPlanSkip] = useState<Set<string>>(new Set());
  // Confirmación expresa del acceso al buzón que el plan reutiliza (si la pide).
  const [planConfirmMail, setPlanConfirmMail] = useState(false);
  // El paso de web estática lleva su propio estado: solo avisa de si hay algo que perder.
  const [staticDirty, setStaticDirty] = useState(false);

  const templates = useQuery({
    queryKey: ['templates'],
    queryFn: () => api.get<{ templates: DbTemplate[] }>('/templates'),
    enabled: open,
    staleTime: Infinity,
  });

  const stacks = useQuery({
    queryKey: ['stacks'],
    queryFn: () => api.get<{ stacks: Stack[] }>('/stacks'),
    enabled: open,
    staleTime: Infinity,
  });

  // Cuentas de GitHub del proyecto: instalaciones de la App y tokens personales.
  const sources = useGithubSources(projectId, open);
  const hasSources = sources.installations.length > 0 || sources.connectors.length > 0;

  // Con una cuenta elegida, el repo se escoge de su lista en vez de pegar la URL.
  const selectedRepo = repoUrl.replace(/^https:\/\/github\.com\//, '');
  const branches = useGithubBranches(source, selectedRepo, open && step === 'git');

  /*
   * Plan de integraciones del repositorio, leído por la API de GitHub antes de
   * crear nada: lo que pide su skyway.json o, si no lo trae, lo detectado
   * (bases de datos, correo, variables). Al crear el servicio, el servidor lo
   * vuelve a leer y lo aplica antes del primer despliegue. Con retardo sobre lo
   * que se teclea, que si no cada letra de la URL era una petición.
   */
  const debouncedRepo = useDebounced(selectedRepo, 700);
  const debouncedBranch = useDebounced(branch.trim(), 700);
  const debouncedRootDir = useDebounced(rootDir.trim(), 700);
  const inferredName = name.trim() || repoUrl.split('/').filter(Boolean).pop()?.replace(/\.git$/, '') || 'app';
  const debouncedName = useDebounced(inferredName, 700);
  const needsKey = `${encodeSource(source)}|${debouncedRepo}|${debouncedBranch}|${debouncedRootDir}|${debouncedName}`;
  const needsEnabled = open && step === 'git' && /^[\w.-]+\/[\w.-]+$/.test(debouncedRepo) && !!debouncedBranch;
  const needs = useQuery({
    queryKey: ['githubNeeds', projectId, needsKey],
    queryFn: () =>
      api.get<EnvAdvice & { envFile: string | null; plan: IntegrationPlan | null }>(
        `/projects/${projectId}/github/needs?${new URLSearchParams({
          repo: debouncedRepo,
          branch: debouncedBranch,
          rootDir: debouncedRootDir,
          source: encodeSource(source),
          name: debouncedName,
        })}`,
      ),
    enabled: needsEnabled,
    staleTime: 300_000,
    retry: false,
  });
  // Otro repo, otras casillas: lo desmarcado para uno no vale para el siguiente.
  useEffect(() => setPlanSkip(new Set()), [debouncedRepo, debouncedBranch, debouncedRootDir, source]);
  const plan = needs.data?.plan ?? null;
  // La confirmación del buzón vale para el plan que se ha visto, no para otro.
  useEffect(() => setPlanConfirmMail(false), [plan?.fingerprint]);
  const showPlan = planHasContent(plan);
  const planApplies = showPlan && !plan.manifestError && plan.vars.some((v) => v.status === 'apply');

  const reset = () => {
    setStep('pick');
    setName('');
    setRepoUrl('');
    setBranch('main');
    setPort('');
    setRootDir('');
    setTemplate(null);
    setImage('');
    setImagePort('');
    setSource(NO_SOURCE);
    setRepoFilter('');
    setStackKey(null);
    setStackPrefix('');
    setStackDomain('');
    setTplInput('');
    setTplPlan(null);
    setPlanSkip(new Set());
    setPlanConfirmMail(false);
    setStaticDirty(false);
  };

  const close = () => {
    reset();
    onClose();
  };

  const create = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api.post<{
        service: Service;
        deployment: Deployment;
        plan?: { result: PlanApplyResult | null; plan: IntegrationPlan | null; error: string | null };
      }>(`/projects/${projectId}/services`, body),
    onSuccess: (data) => {
      const outcome = data.plan;
      if (outcome?.error) {
        toast(`Servicio creado. ${outcome.error} Puedes aplicarlo después desde Variables.`, 'err');
      } else if (outcome?.result && (outcome.result.pending.length > 0 || outcome.result.errors.length > 0)) {
        const partes = [
          outcome.result.pending.length > 0 ? `${outcome.result.pending.length} cambio(s) quedan pendientes de aprobar` : '',
          ...outcome.result.errors,
        ].filter(Boolean);
        toast(`Servicio creado. Desplegando con estos cambios: ${partes.join('. ')}.`, 'ok');
      } else {
        toast('Servicio creado. Desplegando…', 'ok');
      }
      reset();
      onCreated(data.service.id);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const createStack = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api.post<{ services: Service[]; dns?: DnsAutoResult[] }>(`/projects/${projectId}/stacks`, body),
    onSuccess: (data) => {
      toast(`Pila creada. Desplegando ${data.services.length} servicios…`, 'ok');
      // Solo llega para un administrador con el token de Cloudflare configurado.
      const aviso = avisoDns(data.dns);
      if (aviso) toast(aviso.message, aviso.kind);
      reset();
      onStackCreated ? onStackCreated() : onClose();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const selectedStack = stacks.data?.stacks.find((s) => s.key === stackKey) ?? null;

  // Solo hay algo que perder cuando se ha escrito o elegido algo: pasar de
  // pantalla sin rellenar nada no debe pedir confirmación al cerrar.
  const hasInput = Boolean(
    name || repoUrl || branch !== 'main' || port || rootDir || template || image || imagePort ||
    source !== NO_SOURCE || stackKey || tplInput || tplPlan || stackPrefix || stackDomain || staticDirty,
  );

  // Plantillas del catálogo público de Railway, instaladas dentro del proyecto.
  const previewTemplate = useMutation({
    mutationFn: (template: string) =>
      api.post<{ plan: RailwayTemplatePlan }>('/railway-templates/preview', { template }),
    onSuccess: (data) => {
      setTplPlan(data.plan);
      setStackPrefix(data.plan.prefix);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const createTemplate = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api.post<{ services: Service[]; notes: string[]; dns?: DnsAutoResult[] }>(`/projects/${projectId}/railway-templates`, body),
    onSuccess: (data) => {
      toast(`Plantilla instalada. Desplegando ${data.services.length} servicios…`, 'ok');
      const aviso = avisoDns(data.dns);
      if (aviso) toast(aviso.message, aviso.kind);
      reset();
      onStackCreated ? onStackCreated() : onClose();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  /** Logo de un servicio de plantilla: por imagen, o el de GitHub si viene de repo. */
  const templateKind = (svc: { kind: string; image: string }): ModuleKind =>
    svc.kind === 'git' ? 'github' : moduleKind({ type: 'image', config: { image: svc.image } as any });

  const submitStack = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStack) return;
    createStack.mutate({
      stack: selectedStack.key,
      ...(stackPrefix.trim() ? { prefix: stackPrefix.trim() } : {}),
      ...(stackDomain.trim() ? { domain: stackDomain.trim().toLowerCase() } : {}),
    });
  };

  const submitGit = (e: React.FormEvent) => {
    e.preventDefault();
    // El plan lo aplica el servidor (con los permisos de quien crea el
    // servicio) antes del primer despliegue: un solo botón para todo. La
    // huella (`expect`) liga la aprobación a lo que se ha enseñado: si al
    // crear el repositorio pide otra cosa, lo privilegiado queda pendiente.
    create.mutate({
      type: 'git',
      name: inferredName,
      repoUrl: repoUrl.trim(),
      branch: branch.trim() || 'main',
      ...(port.trim() ? { port: Number(port) } : {}),
      ...(rootDir.trim() ? { rootDir: rootDir.trim() } : {}),
      ...(source.kind === 'app' ? { githubInstallationId: source.id } : {}),
      ...(source.kind === 'pat' ? { connectorId: source.id } : {}),
      ...(plan && planApplies
        ? {
            plan: {
              skip: [...planSkip],
              expect: plan.fingerprint,
              ...(mailConfirmation(plan) ? { confirmMailboxAccess: planConfirmMail } : {}),
            },
          }
        : {}),
    });
  };

  const pickRepo = (r: GithubRepo) => {
    setRepoUrl(`https://github.com/${r.fullName}`);
    setBranch(r.defaultBranch);
  };

  const submitDb = (tpl: DbTemplate) => {
    create.mutate({ type: 'database', template: tpl.key });
  };

  return (
    <Modal open={open} onClose={close} title="Nuevo servicio" wide dirty={hasInput}>
      {step === 'pick' && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            onClick={() => setStep('git')}
            className="card card-hover flex flex-col items-start gap-3 p-5 text-left"
          >
            <LogoRow kinds={['github']} size={24} />
            <div>
              <h3 className="text-sm font-medium">Repositorio de GitHub</h3>
              <p className="mt-1 text-xs text-sub">
                Clona, compila (Dockerfile o Nixpacks) y despliega automáticamente
              </p>
            </div>
          </button>
          <button
            onClick={() => setStep('static')}
            className="card card-hover flex flex-col items-start gap-3 p-5 text-left"
          >
            <LogoRow kinds={['html5']} size={24} />
            <div>
              <h3 className="text-sm font-medium">Web estática</h3>
              <p className="mt-1 text-xs text-sub">Páginas HTML. Sube tus archivos o conecta GitHub</p>
            </div>
          </button>
          <button
            onClick={() => setStep('database')}
            className="card card-hover flex flex-col items-start gap-3 p-5 text-left"
          >
            <LogoRow kinds={['postgres', 'redis', 'mysql', 'mongo']} size={17} />
            <div>
              <h3 className="text-sm font-medium">Base de datos</h3>
              <p className="mt-1 text-xs text-sub">PostgreSQL, Redis, MySQL, MongoDB o MinIO listos para usar</p>
            </div>
          </button>
          <button
            onClick={() => setStep('stack')}
            className="card card-hover flex flex-col items-start gap-3 p-5 text-left"
          >
            <LogoRow kinds={['supabase', 'wordpress', 'n8n', 'ghost']} size={19} />
            <div>
              <h3 className="text-sm font-medium">Aplicación completa</h3>
              <p className="mt-1 text-xs text-sub">
                Supabase, WordPress, Ghost, n8n o Metabase con todos sus servicios y su base de datos
              </p>
            </div>
          </button>
          <button
            onClick={() => setStep('image')}
            className="card card-hover flex flex-col items-start gap-3 p-5 text-left"
          >
            <LogoRow kinds={['docker']} size={24} />
            <div>
              <h3 className="text-sm font-medium">Imagen Docker</h3>
              <p className="mt-1 text-xs text-sub">Cualquier imagen pública: Plausible, Uptime Kuma, Grafana, etc.</p>
            </div>
          </button>
        </div>
      )}

      {step === 'static' && (
        <NuevaWebEstatica
          projectId={projectId}
          activo={open}
          onBack={() => {
            setStaticDirty(false);
            setStep('pick');
          }}
          onDirty={setStaticDirty}
          onCreated={(serviceId) => {
            reset();
            onCreated(serviceId);
          }}
        />
      )}

      {step === 'stack' && !selectedStack && !tplPlan && (
        <div>
          {stacks.isLoading && <Spinner label="Cargando aplicaciones…" />}
          {stacks.isError && (
            <p className="px-2.5 py-4 text-center text-xs text-err">{(stacks.error as Error).message}</p>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {stacks.data?.stacks.map((s) => (
              <button
                key={s.key}
                type="button"
                onClick={() => {
                  setStackKey(s.key);
                  setStackPrefix(s.defaultPrefix);
                }}
                className="card group flex flex-col items-start gap-3 p-4 text-left transition-colors hover:border-ok/60"
              >
                <LogoRow kinds={s.logos.map(asKind)} size={19} />
                <div className="min-w-0">
                  <h3 className="text-sm font-medium">{s.label}</h3>
                  <p className="mt-1 text-xs text-sub">{s.description}</p>
                  <p className="mt-1.5 text-xs text-subtle">
                    {s.services.length === 1 ? '1 servicio' : `${s.services.length} servicios`} ·{' '}
                    {Math.round(s.memoryHintMb / 1024)} GB de RAM recomendados
                  </p>
                </div>
              </button>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              previewTemplate.mutate(tplInput.trim());
            }}
            className="mt-5 rounded-lg border border-line bg-bg p-3"
          >
            <p className="text-xs text-sub">
              También es posible instalar cualquier plantilla del catálogo de Railway en este proyecto.
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <input
                className="input min-w-0 flex-1 font-mono sm:text-xs"
                placeholder="https://railway.com/new/template/supabase"
                value={tplInput}
                onChange={(e) => setTplInput(e.target.value)}
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <Button type="submit" variant="ghost" loading={previewTemplate.isPending} disabled={!tplInput.trim()}>
                Ver servicios
              </Button>
            </div>
            <p className="mt-2 text-xs text-subtle">Se mostrarán los servicios que se crearán antes de confirmar.</p>
          </form>

          <div className="mt-4 flex justify-between">
            <Button type="button" variant="ghost" onClick={() => setStep('pick')}>
              Atrás
            </Button>
          </div>
        </div>
      )}

      {step === 'stack' && tplPlan && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            createTemplate.mutate({
              template: tplPlan.code,
              ...(stackPrefix.trim() ? { prefix: stackPrefix.trim() } : {}),
              ...(stackDomain.trim() ? { domain: stackDomain.trim().toLowerCase() } : {}),
            });
          }}
          className="space-y-4"
        >
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-medium">{tplPlan.name}</h3>
              <p className="mt-0.5 text-xs text-sub">{tplPlan.description || 'Plantilla del catálogo de Railway'}</p>
            </div>
            <a
              href={`https://railway.com/new/template/${tplPlan.code}`}
              target="_blank"
              rel="noreferrer"
              className="flex shrink-0 items-center gap-1 text-xs text-sub hover:text-txt"
            >
              En Railway <ExternalLink size={11} />
            </a>
          </div>

          <div className="rounded-lg border border-line bg-bg p-1.5">
            {[...tplPlan.services]
              .sort((a, b) => a.stage - b.stage || a.slug.localeCompare(b.slug))
              .map((svc) => (
                <div
                  key={svc.slug}
                  className="flex flex-col gap-0.5 px-2.5 py-1.5 sm:flex-row sm:items-center sm:gap-2.5"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span className="shrink-0" style={{ color: moduleFg(templateKind(svc)) }}>
                      <ModuleLogo kind={templateKind(svc)} size={15} />
                    </span>
                    <span className="truncate font-mono text-xs sm:w-32 sm:shrink-0">
                      {slugPreview(stackPrefix) || tplPlan.prefix}
                      {svc.slug.slice(tplPlan.prefix.length)}
                    </span>
                  </span>
                  <span className="min-w-0 flex-1 truncate pl-6 font-mono text-xs text-subtle sm:pl-0">
                    {svc.image}
                  </span>
                  {svc.public && (
                    <span className="ml-6 w-fit shrink-0 rounded-md border border-line bg-surface2 px-1.5 py-0.5 text-micro text-sub sm:ml-0">
                      entrada pública
                    </span>
                  )}
                </div>
              ))}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Prefijo de los servicios">
              <input
                className="input font-mono"
                value={stackPrefix}
                onChange={(e) => setStackPrefix(e.target.value)}
                placeholder={tplPlan.prefix}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </Field>
            <Field label="Dominio (opcional)" hint="Se asigna al servicio de entrada de la plantilla">
              <input
                className="input font-mono"
                placeholder="app.midominio.com"
                value={stackDomain}
                onChange={(e) => setStackDomain(e.target.value)}
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </Field>
          </div>

          {(tplPlan.warnings.length > 0 || tplPlan.services.some((s) => s.notes.length > 0)) && (
            <ul className="space-y-1 text-xs text-subtle">
              {tplPlan.warnings.map((w) => (
                <li key={w} className="flex gap-1.5">
                  <span aria-hidden>·</span>
                  <span>{w}</span>
                </li>
              ))}
              {tplPlan.services.flatMap((s) =>
                s.notes.map((n) => (
                  <li key={`${s.slug}-${n}`} className="flex gap-1.5">
                    <span aria-hidden>·</span>
                    <span>
                      <span className="font-mono">{s.templateName}</span>: {n}
                    </span>
                  </li>
                )),
              )}
            </ul>
          )}

          <div className="flex justify-between pt-1">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setTplPlan(null);
                setStackDomain('');
              }}
            >
              Atrás
            </Button>
            <Button type="submit" loading={createTemplate.isPending}>
              Crear y desplegar {tplPlan.services.length} servicios
            </Button>
          </div>
        </form>
      )}

      {step === 'stack' && selectedStack && (
        <form onSubmit={submitStack} className="space-y-4">
          <div className="flex items-start gap-3">
            <span style={{ color: moduleFg(asKind(selectedStack.icon)) }}>
              <ModuleLogo kind={asKind(selectedStack.icon)} size={26} />
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-medium">{selectedStack.label}</h3>
              <p className="mt-0.5 text-xs text-sub">{selectedStack.description}</p>
            </div>
            <a
              href={selectedStack.docsUrl}
              target="_blank"
              rel="noreferrer"
              className="flex shrink-0 items-center gap-1 text-xs text-sub hover:text-txt"
            >
              Documentación <ExternalLink size={11} />
            </a>
          </div>

          <div className="rounded-lg border border-line bg-bg p-1.5">
            {selectedStack.services.map((svc) => (
              <div
                key={svc.key}
                className="flex flex-col gap-0.5 px-2.5 py-1.5 sm:flex-row sm:items-center sm:gap-2.5"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="shrink-0" style={{ color: moduleFg(asKind(svc.icon)) }}>
                    <ModuleLogo kind={asKind(svc.icon)} size={15} />
                  </span>
                  <span className="truncate font-mono text-xs sm:w-28 sm:shrink-0">
                    {slugPreview(stackPrefix) || selectedStack.defaultPrefix}-{svc.key}
                  </span>
                </span>
                <span className="min-w-0 flex-1 truncate pl-6 text-xs text-sub sm:pl-0">
                  {svc.description}
                </span>
                {svc.public && (
                  <span className="ml-6 w-fit shrink-0 rounded-md border border-line bg-surface2 px-1.5 py-0.5 text-micro text-sub sm:ml-0">
                    entrada pública
                  </span>
                )}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Prefijo de los servicios" hint="Se antepone al nombre de cada servicio de la pila">
              <input
                className="input font-mono"
                value={stackPrefix}
                onChange={(e) => setStackPrefix(e.target.value)}
                placeholder={selectedStack.defaultPrefix}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </Field>
            <Field
              label="Dominio (opcional)"
              hint="Sin dominio, la pila solo es accesible dentro del proyecto. Puede añadirse más adelante."
            >
              <input
                className="input font-mono"
                placeholder="app.midominio.com"
                value={stackDomain}
                onChange={(e) => setStackDomain(e.target.value)}
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </Field>
          </div>

          <ul className="space-y-1 text-xs text-subtle">
            {selectedStack.notes.map((note) => (
              <li key={note} className="flex gap-1.5">
                <span aria-hidden>·</span>
                <span>{note}</span>
              </li>
            ))}
          </ul>

          <div className="flex justify-between pt-1">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setStackKey(null);
                setStackDomain('');
              }}
            >
              Atrás
            </Button>
            <Button type="submit" loading={createStack.isPending}>
              Crear y desplegar {selectedStack.services.length} servicios
            </Button>
          </div>
        </form>
      )}

      {step === 'image' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const inferred = name.trim() || image.split('/').pop()?.split(':')[0] || 'servicio';
            create.mutate({
              type: 'image',
              name: inferred,
              image: image.trim(),
              ...(imagePort ? { port: Number(imagePort) } : {}),
            });
          }}
          className="space-y-4"
        >
          <Field label="Imagen" hint="De Docker Hub, ghcr.io, etc. Indica la etiqueta si no quieres usar :latest">
            <div className="relative">
              <input
                className="input pr-10 font-mono"
                placeholder="n8nio/n8n:latest"
                value={image}
                onChange={(e) => setImage(e.target.value)}
                required
                autoFocus
              />
              {/* Reconocemos la imagen mientras escribes: su logo oficial lo confirma. */}
              {(() => {
                const kind = moduleKind({ type: 'image', config: { image } as any });
                if (kind === 'generic' || kind === 'docker') return null;
                return (
                  <span
                    key={kind}
                    className="badge-in pointer-events-none absolute right-3 top-1/2 -translate-y-1/2"
                    style={{ color: moduleFg(kind) }}
                  >
                    <ModuleLogo kind={kind} size={16} />
                  </span>
                );
              })()}
            </div>
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Nombre (opcional)">
              <input className="input" placeholder="Se deduce de la imagen" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Puerto interno (opcional)" hint="Necesario si el servicio responde por HTTP y se le va a asignar un dominio">
              <input
                className="input"
                type="number"
                inputMode="numeric"
                placeholder="5678"
                value={imagePort}
                onChange={(e) => setImagePort(e.target.value)}
              />
            </Field>
          </div>
          <div className="flex justify-between pt-1">
            <Button type="button" variant="ghost" onClick={() => setStep('pick')}>
              Atrás
            </Button>
            <Button type="submit" loading={create.isPending}>
              Crear y desplegar
            </Button>
          </div>
        </form>
      )}

      {step === 'git' && (
        <form onSubmit={submitGit} className="space-y-4">
          {hasSources ? (
            <Field
              label="Cuenta de GitHub"
              hint="Selecciona el repositorio de la cuenta conectada; «URL manual» clona con el token global del servidor"
            >
              <GithubSourceSelect
                sources={sources}
                value={source}
                onChange={(next) => {
                  setSource(next);
                  // Al cambiar de cuenta, el repo elegido deja de tener sentido.
                  setRepoUrl('');
                  setRepoFilter('');
                  setBranch('main');
                }}
              />
            </Field>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-line bg-bg px-3.5 py-3">
              <p className="min-w-0 flex-1 text-xs text-sub">Sin una cuenta conectada solo es posible clonar repositorios públicos.</p>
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
            <Field label="Repositorio" hint={selectedRepo ? undefined : 'Selecciona un repositorio de la cuenta conectada'}>
              <GithubRepoPicker
                source={source}
                selected={selectedRepo}
                filter={repoFilter}
                onFilter={setRepoFilter}
                onPick={pickRepo}
                enabled={open && step === 'git'}
                projectId={projectId}
              />
            </Field>
          ) : (
            <Field
              label="Repositorio"
              hint="URL completa o formato abreviado owner/repo. Para repositorios privados, conecta una cuenta de GitHub o configura el token en Ajustes."
            >
              {/* type="text" y no "url" a propósito: el atajo «owner/repo» es
                  válido aquí y el navegador lo rechazaría como URL. */}
              <input
                className="input font-mono"
                placeholder="https://github.com/usuario/mi-app"
                value={repoUrl}
                onChange={(e) => setRepoUrl(e.target.value)}
                required
                autoFocus
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <RepoAccessHint source={source} repo={repoUrl} projectId={projectId} enabled={open && step === 'git'} />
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
            <Field label="Nombre (opcional)">
              <input className="input" placeholder="Se deduce del repositorio" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
          </div>
          {/* Que el servicio nace con el despliegue automático activado se decía
              solo en Ajustes, y no todo el mundo espera que un push despliegue. */}
          <p className="-mt-1 text-xs text-subtle">
            Despliegue automático activado: cada push a <span className="font-mono">{branch || 'main'}</span> se despliega (al
            instante con la GitHub App; si no, en un minuto como máximo). Se puede desactivar en Ajustes del servicio.
          </p>

          {/* El plan se enseña antes de crear nada; cada recurso se puede
              omitir, y lo que no se aplique aquí se aplica después desde Variables. */}
          {needsEnabled && (
            <div className="rounded-lg border border-dashed border-line bg-bg px-3.5 py-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-sub">
                  {plan?.source === 'manifest' ? `Plan de ${plan.manifestFile}` : 'Plan según el repositorio'}
                </span>
                {needs.isFetching && (
                  <span className="flex items-center gap-1.5 text-subtle">
                    <Loader2 size={12} className="animate-spin" aria-hidden /> Analizando…
                  </span>
                )}
              </div>
              {needs.isError && !needs.isFetching && (
                <p className="mt-1.5 text-subtle">
                  No se ha podido analizar el repositorio ({(needs.error as Error).message}). Podrás conectar sus bases y su correo
                  después, desde Variables y Correo.
                </p>
              )}
              {needs.data && !needs.isFetching && !showPlan && (
                <p className="mt-1.5 text-subtle">
                  No se han detectado bases de datos, correo ni variables de ejemplo. Si las necesitas, podrás conectarlas desde
                  Variables.
                </p>
              )}
              {needs.data && !needs.isFetching && showPlan && (
                <div className="mt-2 flex flex-col gap-2">
                  {plan.source === 'detection' && needs.data.needs && needs.data.needs.engines.length > 0 && (
                    <p className="text-subtle">
                      Parece necesitar: {needs.data.needs.engines.map((e) => `${e.label} (${e.evidence})`).join(' · ')}
                    </p>
                  )}
                  <IntegrationPlanView
                    plan={plan}
                    skip={planSkip}
                    confirmMail={planConfirmMail}
                    onConfirmMail={setPlanConfirmMail}
                    onToggle={(key, include) =>
                      setPlanSkip((prev) => {
                        const next = new Set(prev);
                        if (include) next.delete(key);
                        else next.add(key);
                        return next;
                      })
                    }
                  />
                </div>
              )}
            </div>
          )}

          <Avanzado resumen="Puerto interno y directorio raíz">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Puerto interno" hint="Si se deja vacío, se usa el que declare la imagen (EXPOSE) o, en su defecto, 3000">
                <input
                  className="input"
                  type="number"
                  inputMode="numeric"
                  placeholder="Automático"
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                />
              </Field>
              <Field
                label="Directorio raíz"
                hint={avisoRootDir(rootDir)?.hint ?? 'Para monorepositorios; por ejemplo, apps/api'}
                error={avisoRootDir(rootDir)?.error}
              >
                <input className="input" placeholder="." value={rootDir} onChange={(e) => setRootDir(e.target.value)} />
              </Field>
            </div>
          </Avanzado>
          <div className="flex justify-between pt-1">
            <Button type="button" variant="ghost" onClick={() => setStep('pick')}>
              Atrás
            </Button>
            <Button type="submit" loading={create.isPending} disabled={!repoUrl.trim() || needs.isFetching}>
              {planApplies ? 'Crear, aplicar el plan y desplegar' : 'Crear y desplegar'}
            </Button>
          </div>
        </form>
      )}

      {step === 'database' && (
        <div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {templates.data?.templates.map((tpl) => (
              <button
                key={tpl.key}
                disabled={create.isPending}
                onClick={() => {
                  setTemplate(tpl.key);
                  submitDb(tpl);
                }}
                className={cx(
                  'card flex items-center gap-3 p-4 text-left transition-colors hover:border-info/60 disabled:opacity-60',
                  template === tpl.key && create.isPending && 'border-info/70',
                )}
              >
                <span
                  className="shrink-0"
                  style={{ color: moduleFg(TEMPLATE_KIND[tpl.key] ?? 'generic') }}
                >
                  <ModuleLogo kind={TEMPLATE_KIND[tpl.key] ?? 'generic'} size={20} />
                </span>
                <div className="min-w-0">
                  <h3 className="text-sm font-medium">{tpl.label}</h3>
                  <p className="truncate text-xs text-sub">{tpl.description}</p>
                  <p className="mt-0.5 truncate font-mono text-xs text-subtle">
                    {tpl.image}:{tpl.defaultVersion}
                  </p>
                </div>
              </button>
            ))}
          </div>
          <div className="mt-4 flex justify-between">
            <Button type="button" variant="ghost" onClick={() => setStep('pick')}>
              Atrás
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
