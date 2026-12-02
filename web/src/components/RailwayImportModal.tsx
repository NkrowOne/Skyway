import { lazy, Suspense, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, ArrowRight, CheckCircle2, Cloud, Database, GitBranch, Package, TrainFront } from 'lucide-react';
import { api } from '../api';
import { CloudflareConfigView, DnsAutoResult } from '../types';
import { avisoDns } from './DnsAutoResult';
import { Button, CopyButton, Field, Modal, useToast } from './ui';
import { cx } from '../utils';

// El modal de copia trae su propio visor de logs: solo se descarga al usarlo.
const DataMigrationModal = lazy(() => import('./DataMigrationModal'));

interface RailwayProject {
  id: string;
  name: string;
  team: string | null;
}

interface PlannedService {
  railwayName: string;
  kind: 'git' | 'database' | 'image' | 'skipped';
  template?: string;
  version?: string;
  image?: string;
  repoUrl?: string;
  branch?: string;
  port?: number | null;
  domains: string[];
  volumeMounts: string[];
  varCount: number;
  notes: string[];
}

interface Plan {
  railwayProjectId: string;
  projectName: string;
  environment: { id: string; name: string };
  environments: { id: string; name: string }[];
  services: PlannedService[];
  sharedVarCount: number;
  warnings: string[];
}

export interface ImportReport {
  ts: number;
  railwayProject: string;
  environment: string;
  projectId: string;
  projectName: string;
  created: { name: string; kind: string; notes: string[] }[];
  skipped: { name: string; notes: string[] }[];
  warnings: string[];
  dataCopy: {
    service: string;
    template: string;
    command: string | null;
    note: string;
    /** Servicio creado en Skyway: permite lanzar la copia desde aquí. */
    serviceId?: string | null;
    /** URL pública del origen en Railway, si Railway la exponía. */
    sourceUrl?: string | null;
    /** El motor admite copia automatizada (Postgres, MySQL, Mongo). */
    automatable?: boolean;
  }[];
  nextSteps: string[];
}

const KIND_META: Record<string, { label: string; icon: typeof GitBranch; cls: string }> = {
  git: { label: 'Repositorio', icon: GitBranch, cls: 'text-acc' },
  database: { label: 'Base de datos', icon: Database, cls: 'text-info' },
  image: { label: 'Imagen Docker', icon: Package, cls: 'text-warn' },
  skipped: { label: 'Omitido', icon: Package, cls: 'text-sub' },
};

export function ImportReportView({ report }: { report: ImportReport }) {
  const [copying, setCopying] = useState<ImportReport['dataCopy'][number] | null>(null);
  return (
    <div className="space-y-4 text-sm">
      <div className="flex items-center gap-2 text-ok">
        <CheckCircle2 size={18} />
        <p className="font-medium">
          «{report.railwayProject}» (entorno {report.environment}) importado como «{report.projectName}»
        </p>
      </div>

      <div>
        <h3 className="mb-2 eyebrow text-sub">Servicios creados</h3>
        <ul className="space-y-1.5">
          {report.created.map((c) => (
            <li key={c.name} className="rounded-lg border border-line bg-surface2 px-3 py-2">
              <span className="font-medium">{c.name}</span> <span className="text-xs text-sub">({c.kind})</span>
              {c.notes.map((n, i) => (
                <p key={i} className="mt-0.5 text-xs text-sub">• {n}</p>
              ))}
            </li>
          ))}
          {report.skipped.map((s) => (
            <li key={s.name} className="rounded-lg border border-line/60 bg-surface2/50 px-3 py-2 text-sub">
              <span>{s.name}</span> <span className="text-xs">(omitido: {s.notes.join(" ")})</span>
            </li>
          ))}
        </ul>
      </div>

      {report.dataCopy.length > 0 && (
        <div>
          <h3 className="mb-2 eyebrow text-sub">Copia de datos</h3>
          <div className="space-y-2">
            {report.dataCopy.map((d) => (
              <div key={d.service} className="rounded-lg border border-line bg-surface2 p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-medium">{d.service} ({d.template})</p>
                    <p className="mt-1 text-xs text-sub">{d.note}</p>
                  </div>
                  {d.automatable && d.serviceId && (
                    <Button size="sm" variant="secondary" onClick={() => setCopying(d)}>
                      <Database size={13} /> Copiar datos ahora
                    </Button>
                  )}
                </div>
                {d.command && (
                  <details className="mt-2">
                    <summary className="cursor-pointer list-none text-xs text-subtle hover:text-sub">
                      Comando equivalente para el servidor
                    </summary>
                    <div className="mt-1.5 flex items-start gap-1">
                      <code className="block flex-1 overflow-x-auto whitespace-pre rounded-md bg-term p-2 font-mono text-micro text-txt/[.88]">
                        {d.command}
                      </code>
                      <CopyButton value={d.command} />
                    </div>
                  </details>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {report.warnings.length > 0 && (
        <div>
          <h3 className="mb-2 eyebrow text-sub">Puntos a revisar</h3>
          <ul className="space-y-1 text-xs text-warn">
            {report.warnings.map((w, i) => (
              <li key={i} className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/5 px-3 py-2">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                <span>{w}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <h3 className="mb-2 eyebrow text-sub">Siguientes pasos</h3>
        <ol className="list-inside list-decimal space-y-1 text-xs text-sub">
          {report.nextSteps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      </div>

      {copying?.serviceId && (
        <Suspense fallback={null}>
          <DataMigrationModal
            open
            onClose={() => setCopying(null)}
            serviceId={copying.serviceId}
            serviceName={copying.service}
            defaultSourceUrl={copying.sourceUrl ?? null}
          />
        </Suspense>
      )}
    </div>
  );
}

/** Dominios que crearía la importación (sin repetir), en el orden de sus servicios. */
function dominiosDelPlan(plan: Plan): string[] {
  return [...new Set(plan.services.filter((s) => s.kind !== 'skipped').flatMap((s) => s.domains.map((d) => d.toLowerCase())))];
}

export default function RailwayImportModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const navigate = useNavigate();
  const [step, setStep] = useState<'token' | 'pick' | 'preview' | 'done'>('token');
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState('');
  const [projects, setProjects] = useState<RailwayProject[]>([]);
  const [manualId, setManualId] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [envId, setEnvId] = useState<string>('');
  const [projectName, setProjectName] = useState('');
  // Si el usuario ya tocó el nombre, cambiar de entorno no se lo pisa.
  const nameTouchedRef = useRef(false);
  const [client, setClient] = useState('');
  const [report, setReport] = useState<ImportReport | null>(null);
  /**
   * Dominios marcados para crear su registro en Cloudflare. Vienen del
   * proyecto de Railway (quien los puso no tuvo que demostrar que eran
   * suyos): ninguno se configura sin que el administrador lo marque aquí.
   */
  const [dnsDomains, setDnsDomains] = useState<string[]>([]);
  // Importar es solo del administrador, igual que esta consulta.
  const cloudflare = useQuery({
    queryKey: ['cloudflareConfig'],
    queryFn: () => api.get<CloudflareConfigView>('/cloudflare/config'),
    enabled: open,
    staleTime: 60_000,
    retry: false,
  });

  const reset = () => {
    setStep('token');
    setToken('');
    setProjects([]);
    setManualId('');
    setSelectedId(null);
    setPlan(null);
    setEnvId('');
    setProjectName('');
    setClient('');
    setReport(null);
    setDnsDomains([]);
  };

  const close = () => {
    if (busy) return; // no cerrar con una operación en vuelo: una importación a medias deja el proyecto a medio crear
    reset();
    onClose();
  };

  const connect = async () => {
    setBusy(true);
    try {
      const res = await api.post<{ projects: RailwayProject[] }>('/import/railway/projects', { token });
      setProjects(res.projects);
      setStep('pick');
      if (res.projects.length === 0) toast('El token es válido, pero no se ha encontrado ningún proyecto. Puedes indicar el ID del proyecto manualmente.', 'info');
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const analyze = async (projectId: string, environmentId?: string) => {
    setBusy(true);
    try {
      const res = await api.post<{ plan: Plan }>('/import/railway/analyze', {
        token,
        projectId,
        ...(environmentId ? { environmentId } : {}),
      });
      setPlan(res.plan);
      // Otro proyecto u otro entorno: lo marcado antes ya no vale.
      setDnsDomains([]);
      setSelectedId(projectId);
      setEnvId(res.plan.environment.id);
      if (!nameTouchedRef.current) setProjectName(res.plan.projectName);
      setStep('preview');
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (!selectedId || !envId) return;
    setBusy(true);
    try {
      const res = await api.post<{ project: { id: string }; report: ImportReport; dns?: DnsAutoResult[] }>('/import/railway/run', {
        token,
        projectId: selectedId,
        environmentId: envId,
        projectName,
        ...(client.trim() ? { client } : {}),
        ...(dnsDomains.length > 0 ? { dnsDomains } : {}),
      });
      setReport(res.report);
      setStep('done');
      toast('Proyecto importado', 'ok');
      // Solo los dominios marcados: los que aún apuntan a Railway son conflictos y no se tocan.
      const aviso = avisoDns(res.dns);
      if (aviso) toast(aviso.message, aviso.kind);
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={close} title="Importar desde Railway" wide>
      {step === 'token' && (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (token.trim().length >= 10 && !busy) void connect();
          }}
        >
          <div className="flex items-start gap-3 rounded-lg border border-line bg-surface2 p-3 text-xs text-sub">
            <TrainFront size={16} className="mt-0.5 shrink-0 text-acc" />
            <p>
              Skyway leerá tus proyectos mediante la API oficial de Railway y recreará los servicios, las variables (las referencias{' '}
              <span className="font-mono text-info">{'${{Servicio.VAR}}'}</span> funcionan igual), los dominios propios y los
              volúmenes. El token se utiliza solo durante la importación y <strong className="text-txt">no se guarda</strong>.
            </p>
          </div>
          <Field
            label="Token de cuenta de Railway"
            hint="Se crea en railway.com → Account Settings → Tokens (sin seleccionar equipo para incluir también los proyectos personales)"
          >
            <input
              className="input font-mono"
              type="password"
              placeholder="xxxxxxxx-xxxx-…"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoFocus
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </Field>
          <div className="flex justify-end">
            <Button type="submit" loading={busy} disabled={token.trim().length < 10}>
              Conectar <ArrowRight size={14} />
            </Button>
          </div>
        </form>
      )}

      {step === 'pick' && (
        <div className="space-y-4">
          {projects.length > 0 && (
            <div className="max-h-72 space-y-2 overflow-y-auto overscroll-contain">
              {projects.map((p) => (
                <button
                  key={p.id}
                  disabled={busy}
                  onClick={() => analyze(p.id)}
                  className="card flex w-full items-center justify-between p-3.5 text-left transition-colors hover:border-acc/60"
                >
                  <div>
                    <p className="text-sm font-medium">{p.name}</p>
                    <p className="text-xs text-sub">{p.team ? `Equipo: ${p.team}` : 'Personal'} ({p.id})</p>
                  </div>
                  <ArrowRight size={15} className="text-sub" />
                </button>
              ))}
            </div>
          )}
          <details className="text-xs text-sub" open={projects.length === 0}>
            <summary className="cursor-pointer hover:text-txt">Indicar el ID de un proyecto que no aparece en la lista</summary>
            <form
              className="mt-2 flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (manualId.trim() && !busy) void analyze(manualId.trim());
              }}
            >
              <input
                className="input min-w-0 flex-1 basis-48 font-mono sm:text-xs"
                placeholder="ID del proyecto (ajustes del proyecto en Railway)"
                value={manualId}
                onChange={(e) => setManualId(e.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <Button size="sm" variant="outline" type="submit" disabled={!manualId.trim() || busy}>
                Analizar
              </Button>
            </form>
          </details>
          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep('token')}>
              Atrás
            </Button>
          </div>
        </div>
      )}

      {step === 'preview' && plan && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Nombre en Skyway">
              <input
                className="input"
                value={projectName}
                onChange={(e) => {
                  nameTouchedRef.current = true;
                  setProjectName(e.target.value);
                }}
              />
            </Field>
            <Field label="Empresa / cliente (opcional)">
              <input className="input" value={client} onChange={(e) => setClient(e.target.value)} placeholder="Acme S.L." />
            </Field>
          </div>
          {plan.environments.length > 1 && (
            <Field label="Entorno de Railway a importar">
              <select
                className="input"
                value={envId}
                onChange={(e) => {
                  setEnvId(e.target.value);
                  analyze(plan.railwayProjectId, e.target.value);
                }}
              >
                {plan.environments.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            </Field>
          )}

          <div className="max-h-64 space-y-2 overflow-y-auto overscroll-contain">
            {plan.services.map((s) => {
              const meta = KIND_META[s.kind];
              const Icon = meta.icon;
              return (
                <div key={s.railwayName} className={cx('card p-3', s.kind === 'skipped' && 'opacity-60')}>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <Icon size={15} className={cx('shrink-0', meta.cls)} />
                    <span className="min-w-0 truncate text-sm font-medium">{s.railwayName}</span>
                    <span className="text-xs text-sub">→ {meta.label}</span>
                    <span className="ml-auto text-xs text-sub">
                      {[
                        s.varCount > 0 && `${s.varCount} variables`,
                        s.domains.length > 0 && `${s.domains.length} dominio(s)`,
                        s.volumeMounts.length > 0 && `${s.volumeMounts.length} volumen(es)`,
                      ]
                        .filter(Boolean)
                        .join(', ')}
                    </span>
                  </div>
                  {(s.kind === 'git' ? [`${s.repoUrl} (${s.branch})`] : s.kind === 'image' ? [s.image] : []).map((l) => (
                    <p key={l} className="mt-1 truncate font-mono text-xs text-sub">{l}</p>
                  ))}
                  {s.kind !== 'skipped' && s.domains.length > 0 && (
                    <p className="mt-1 break-all font-mono text-xs text-sub">{s.domains.join(', ')}</p>
                  )}
                  {s.notes.map((n, i) => (
                    <p key={i} className="mt-1 text-xs text-sub">• {n}</p>
                  ))}
                </div>
              );
            })}
          </div>

          {cloudflare.data?.configured && dominiosDelPlan(plan).length > 0 && (
            <fieldset className="space-y-2 rounded-lg border border-line p-3">
              <legend className="flex items-center gap-1.5 px-1 text-xs font-medium text-txt">
                <Cloud size={13} className="text-warn" /> DNS en Cloudflare
              </legend>
              <p className="text-xs leading-5 text-sub">
                Estos dominios vienen del proyecto de Railway. Marca solo los que quieras que Skyway configure en tu Cloudflare: se crea su
                registro A hacia este servidor si el nombre no tiene ninguno; si ya lo tiene (por ejemplo, el que apunta a Railway), se
                informa como conflicto y no se modifica.
              </p>
              <div className="flex flex-col gap-1.5">
                {dominiosDelPlan(plan).map((d) => (
                  <label key={d} className="flex min-w-0 cursor-pointer items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={dnsDomains.includes(d)}
                      onChange={(e) => setDnsDomains((prev) => (e.target.checked ? [...prev, d] : prev.filter((x) => x !== d)))}
                      className="h-[15px] w-[15px] shrink-0 accent-acc max-sm:h-4 max-sm:w-4"
                    />
                    <span className="min-w-0 break-all font-mono">{d}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          {plan.sharedVarCount > 0 && (
            <p className="text-xs text-sub">
              + {plan.sharedVarCount} variable(s) compartida(s) del entorno → variables compartidas del proyecto
            </p>
          )}
          {plan.warnings.map((w, i) => (
            <p key={i} className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/5 px-3 py-2 text-xs text-warn">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>{w}</span>
            </p>
          ))}

          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep('pick')}>
              Atrás
            </Button>
            <Button onClick={run} loading={busy}>
              Importar {plan.services.filter((s) => s.kind !== 'skipped').length} servicios
            </Button>
          </div>
        </div>
      )}

      {step === 'done' && report && (
        <div className="space-y-4">
          <ImportReportView report={report} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close}>
              Cerrar
            </Button>
            <Button
              onClick={() => {
                const id = report.projectId;
                close();
                navigate(`/projects/${id}`);
              }}
            >
              Ir al proyecto <ArrowRight size={14} />
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
