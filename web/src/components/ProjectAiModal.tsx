import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import { api } from '../api';
import AsistenteProyecto from './AsistenteProyecto';
import { Button, Chip, ConfirmModal, CopyButton, EmptyState, ErrorState, Field, Modal, Skeleton, useToast } from './ui';
import { PROVIDER_LABEL, ProjectAiView } from '../aitypes';
import { parseEuros } from '../negocio';
import { cx, fmtDate, fmtMoney, timeAgo } from '../utils';

const NUM = new Intl.NumberFormat('es-ES');

/** Tarifa por millón de tokens: llega en céntimos con decimales y se enseña en unidades de la moneda. */
const fmtTarifa = (cents: number) =>
  (cents / 100).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

/** Clave recién emitida: solo existe en esta respuesta. */
interface ClaveNueva {
  key: string;
  notices: string[];
  redeployed: number;
}

/**
 * IA del proyecto: una clave de la pasarela vinculada al proyecto que Skyway
 * inyecta en sus servicios, con el consumo del ciclo medido por proyecto y las
 * tarifas vigentes.
 */
export default function ProjectAiModal({
  open,
  onClose,
  projectId,
  projectName,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  projectName: string;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [redeploy, setRedeploy] = useState(true);
  const [nueva, setNueva] = useState<ClaveNueva | null>(null);
  const [confirmar, setConfirmar] = useState<'rotar' | 'desactivar' | null>(null);

  const q = useQuery({
    queryKey: ['projectAi', projectId],
    queryFn: () => api.get<ProjectAiView>(`/projects/${projectId}/ai`),
    enabled: open,
  });

  // La clave se muestra una sola vez: al cerrar se olvida.
  useEffect(() => {
    if (!open) {
      setNueva(null);
      setConfirmar(null);
      setRedeploy(true);
    }
  }, [open]);

  const refrescar = (ai: ProjectAiView) => {
    queryClient.setQueryData(['projectAi', projectId], ai);
    queryClient.invalidateQueries({ queryKey: ['projectAi', projectId] });
    // Los servicios pasan a «con cambios sin desplegar» (o dejan de estarlo).
    queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    queryClient.invalidateQueries({ queryKey: ['projects'] });
  };

  const activar = useMutation({
    mutationFn: () =>
      api.post<{ key: string; notices: string[]; redeployed: number; ai: ProjectAiView }>(`/projects/${projectId}/ai`, { redeploy }),
    onSuccess: (r) => {
      setNueva({ key: r.key, notices: r.notices, redeployed: r.redeployed });
      refrescar(r.ai);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const rotar = useMutation({
    mutationFn: () =>
      api.post<{ key: string; redeployed: number; ai: ProjectAiView }>(`/projects/${projectId}/ai/rotate`, {
        redeploy: (q.data?.services ?? []).some((s) => s.deployed),
      }),
    onSuccess: (r) => {
      setConfirmar(null);
      setNueva({ key: r.key, notices: [], redeployed: r.redeployed });
      refrescar(r.ai);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const desactivar = useMutation({
    mutationFn: () => api.del<{ ok: true; ai: ProjectAiView }>(`/projects/${projectId}/ai`),
    onSuccess: (r) => {
      setConfirmar(null);
      setNueva(null);
      refrescar(r.ai);
      toast('IA del proyecto desactivada. Las variables desaparecen en el próximo despliegue de cada servicio.', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const d = q.data;
  const hayDesplegados = !!d?.services.some((s) => s.deployed);

  return (
    <Modal open={open} onClose={onClose} title={`IA de ${projectName}`} wide>
      {q.isLoading ? (
        <div className="space-y-3">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : q.isError || !d ? (
        <ErrorState title="No se ha podido cargar la IA del proyecto" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : (
        <div className="space-y-5">
          {nueva && <ClaveEmitida nueva={nueva} view={d} />}

          {!d.enabled ? (
            <Desactivada
              d={d}
              hayDesplegados={hayDesplegados}
              redeploy={redeploy}
              setRedeploy={setRedeploy}
              onActivar={() => activar.mutate()}
              activando={activar.isPending}
            />
          ) : (
            <Activada
              d={d}
              projectId={projectId}
              onCambio={refrescar}
              onRotar={() => setConfirmar('rotar')}
              onDesactivar={() => setConfirmar('desactivar')}
            />
          )}
        </div>
      )}

      <ConfirmModal
        open={confirmar === 'rotar'}
        onClose={() => setConfirmar(null)}
        onConfirm={() => rotar.mutate()}
        title="Renovar la clave de IA"
        message="La clave anterior deja de funcionar de inmediato. Los servicios ya desplegados se vuelven a desplegar para recibir la clave nueva; hasta que terminen, sus peticiones de IA se rechazan."
        confirmLabel="Renovar la clave"
        confirmVariant="primary"
        loading={rotar.isPending}
      />
      <ConfirmModal
        open={confirmar === 'desactivar'}
        onClose={() => setConfirmar(null)}
        onConfirm={() => desactivar.mutate()}
        title="Desactivar la IA del proyecto"
        message="La clave se revoca y deja de funcionar de inmediato. Las variables de IA desaparecen de los servicios en su próximo despliegue. El consumo ya medido se conserva."
        confirmLabel="Desactivar la IA"
        loading={desactivar.isPending}
      />
    </Modal>
  );
}

/** Clave en claro, visible solo hasta cerrar el modal. */
function ClaveEmitida({ nueva, view }: { nueva: ClaveNueva; view: ProjectAiView }) {
  const faltaDesplegar = nueva.redeployed === 0 && view.services.some((s) => s.deployed && s.pending);
  return (
    <div className="rounded-lg border border-acc/30 bg-acc/[.06] p-4">
      <p className="text-sm font-medium">Clave de IA del proyecto</p>
      <div className="mt-2 flex items-center gap-2 rounded-lg border border-line bg-bg/40 px-3 py-2">
        <code className="min-w-0 flex-1 break-all font-mono text-xs" aria-label="Clave de IA del proyecto">{nueva.key}</code>
        <CopyButton value={nueva.key} title="Copiar la clave" />
      </div>
      <p className="mt-2 text-xs text-warn">Esta clave se muestra una sola vez. Cópiala ahora si la necesitas fuera de Skyway; si la pierdes, renueva la clave.</p>
      {nueva.notices.length > 0 && (
        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-subtle">
          {nueva.notices.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
      {nueva.redeployed > 0 && (
        <p className="mt-2 text-xs text-subtle">
          {nueva.redeployed === 1 ? 'Se ha iniciado el despliegue de 1 servicio.' : `Se ha iniciado el despliegue de ${nueva.redeployed} servicios.`}
        </p>
      )}
      {faltaDesplegar && (
        <p className="mt-2 text-xs text-warn">Los servicios necesitan volver a desplegarse para recibir las variables de IA.</p>
      )}
    </div>
  );
}

function EstadoProveedores({ d }: { d: ProjectAiView }) {
  if (d.providers.length === 0) return null;
  return (
    <Field label="Proveedores">
      <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
        {d.providers.map((p) => (
          <li key={p.provider} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
            <span className="font-medium">{PROVIDER_LABEL[p.provider]}</span>
            <Chip size="sm" tone={p.configured ? 'ok' : 'warn'}>{p.configured ? 'Configurado' : 'Sin configurar'}</Chip>
            <Chip size="sm" tone={p.billable ? 'ok' : 'warn'}>{p.billable ? 'Con tarifa' : 'Sin tarifa'}</Chip>
            <span className="text-xs text-subtle">{p.models === 1 ? '1 modelo' : `${p.models} modelos`}</span>
            {p.problem && <span className="basis-full text-xs text-warn">{p.problem}</span>}
          </li>
        ))}
      </ul>
    </Field>
  );
}

function Desactivada({
  d,
  hayDesplegados,
  redeploy,
  setRedeploy,
  onActivar,
  activando,
}: {
  d: ProjectAiView;
  hayDesplegados: boolean;
  redeploy: boolean;
  setRedeploy: (v: boolean) => void;
  onActivar: () => void;
  activando: boolean;
}) {
  return (
    <>
      <div className="flex items-start gap-3">
        <Sparkles size={18} className="mt-0.5 shrink-0 text-acc-soft" aria-hidden />
        <p className="text-sm text-sub">
          La IA del proyecto crea una clave propia para este proyecto. Skyway la inyecta en sus servicios como variables de entorno, mide su
          uso por separado y lo factura{d.account ? <> a la cuenta <span className="font-medium text-txt">{d.account.name}</span></> : ' a la cuenta del proyecto'} con las tarifas vigentes.
        </p>
      </div>
      <EstadoProveedores d={d} />
      {d.canActivate ? (
        <div className="space-y-3">
          {hayDesplegados && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="h-4 w-4 shrink-0 accent-acc" checked={redeploy} onChange={(e) => setRedeploy(e.target.checked)} />
              Volver a desplegar los servicios ahora
            </label>
          )}
          <Button onClick={onActivar} loading={activando}>
            <Sparkles size={14} /> Activar la IA
          </Button>
        </div>
      ) : (
        <p className="rounded-lg border border-line bg-surface2/40 px-3 py-2 text-sm text-sub">
          {d.reasonText ?? 'No es posible activar la IA en este proyecto.'}
        </p>
      )}
    </>
  );
}

/**
 * Cómo se cobra el consumo del proyecto: facturado aparte o incluido en el servicio
 * contratado. Lo incluido lo paga la casa, así que exige un presupuesto mensual.
 */
function Cobro({ projectId, clave, onCambio }: { projectId: string; clave: NonNullable<ProjectAiView['key']>; onCambio: (ai: ProjectAiView) => void }) {
  const toast = useToast();
  const [presupuesto, setPresupuesto] = useState(clave.budgetCentsMonth == null ? '' : (clave.budgetCentsMonth / 100).toFixed(2).replace('.', ','));
  const cents = parseEuros(presupuesto);
  const cambiar = useMutation({
    mutationFn: () =>
      api.patch<{ ai: ProjectAiView }>(`/projects/${projectId}/ai`, clave.included ? { included: false } : { included: true, budgetCentsMonth: cents }),
    onSuccess: (r) => {
      onCambio(r.ai);
      toast(r.ai.key?.included ? 'El consumo de este proyecto ya no se factura aparte.' : 'El consumo de este proyecto se factura a partir de ahora.', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  return (
    <section>
      <h3 className="text-sm font-semibold">Cobro del consumo</h3>
      <p className="mt-0.5 text-xs text-subtle">
        {clave.included
          ? 'Incluido en el servicio contratado: se mide y gasta el presupuesto, pero no se factura.'
          : 'Se factura a la cuenta con las tarifas vigentes. Si el servicio contratado ya incluye la IA, márcalo para no cobrarla dos veces: al alcanzar el presupuesto, se detiene hasta el ciclo siguiente.'}
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        {!clave.included && (
          <Field label="Presupuesto mensual (€)">
            <input className="input tnum" inputMode="decimal" value={presupuesto} onChange={(e) => setPresupuesto(e.target.value)} placeholder="20,00" />
          </Field>
        )}
        <Button size="sm" variant="outline" onClick={() => cambiar.mutate()} loading={cambiar.isPending} disabled={!clave.included && cents == null}>
          {clave.included ? 'Facturar el consumo' : 'Incluir en el servicio'}
        </Button>
      </div>
    </section>
  );
}

function Activada({
  d,
  projectId,
  onCambio,
  onRotar,
  onDesactivar,
}: {
  d: ProjectAiView;
  projectId: string;
  onCambio: (ai: ProjectAiView) => void;
  onRotar: () => void;
  onDesactivar: () => void;
}) {
  const k = d.key;
  const u = d.usage;
  const money = (c: number) => fmtMoney(c, u.currency);
  const conCoste = u.costCents !== undefined;
  return (
    <>
      {k && (
        <section className="rounded-lg border border-line p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm">{k.prefix}…</span>
            <Chip size="sm" tone={k.status === 'active' ? 'ok' : 'warn'} dot>{k.status === 'active' ? 'Activa' : 'Suspendida'}</Chip>
            {d.account && <Chip size="sm">{d.account.name}</Chip>}
            {k.included && <Chip size="sm" tone="info">Incluida en el servicio</Chip>}
          </div>
          {k.status === 'suspended' && (
            <p className="mt-2 text-xs text-warn">La clave está cortada por impago de la cuenta o por una suspensión manual. Mientras tanto, las peticiones de IA se rechazan.</p>
          )}
          <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
            {(d.isAdmin || !k.included) && (
              <div>
                <dt className="text-micro uppercase tracking-wide text-subtle">Presupuesto del ciclo</dt>
                <dd className="tnum">
                  {k.budgetCentsMonth == null ? `${money(k.spendCentsCycle)} · Sin límite` : `${money(k.spendCentsCycle)} / ${money(k.budgetCentsMonth)}`}
                </dd>
              </div>
            )}
            <div>
              <dt className="text-micro uppercase tracking-wide text-subtle">Límite de ritmo</dt>
              <dd className="tnum">{k.rateLimitRpm ? `${NUM.format(k.rateLimitRpm)}/min` : 'Sin límite'}</dd>
            </div>
            <div>
              <dt className="text-micro uppercase tracking-wide text-subtle">Último uso</dt>
              <dd>{k.lastUsedAt ? timeAgo(k.lastUsedAt) : 'Todavía sin uso'}</dd>
            </div>
          </dl>
        </section>
      )}

      {k && d.isAdmin && <Cobro key={`${k.id}:${k.included}`} projectId={projectId} clave={k} onCambio={onCambio} />}

      <AsistenteProyecto projectId={projectId} isAdmin={d.isAdmin} />

      <section>
        <h3 className="text-sm font-semibold">Variables inyectadas</h3>
        <p className="mt-0.5 text-xs text-subtle">Llegan a los servicios del proyecto en su próximo despliegue.</p>
        <ul className="mt-2 flex flex-col divide-y divide-line rounded-lg border border-line">
          {d.variables.map((v) => (
            <li key={v.name} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2">
              <span className="font-mono text-xs">{v.name}</span>
              <span className="min-w-0 flex-1 break-all font-mono text-xs text-subtle">{v.value ?? '••••••'}</span>
            </li>
          ))}
        </ul>
        {(d.endpoints.gemini || d.endpoints.openai || d.endpoints.anthropic) && (
          <dl className="mt-3 space-y-1 text-xs">
            {([['Gemini', d.endpoints.gemini], ['OpenAI', d.endpoints.openai], ['Anthropic', d.endpoints.anthropic]] as const).map(
              ([etiqueta, url]) =>
                url && (
                  <div key={etiqueta} className="flex flex-wrap items-center gap-2">
                    <dt className="w-20 text-subtle">{etiqueta}</dt>
                    <dd className="min-w-0 break-all font-mono">{url}</dd>
                    <CopyButton value={url} title={`Copiar la dirección de ${etiqueta}`} />
                  </div>
                ),
            )}
          </dl>
        )}
      </section>

      {d.services.length > 0 && (
        <section>
          <h3 className="text-sm font-semibold">Servicios</h3>
          <ul className="mt-2 flex flex-col divide-y divide-line rounded-lg border border-line">
            {d.services.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                <span className="min-w-0 truncate font-medium">{s.name}</span>
                {s.pending && s.deployed && <Chip size="sm" tone="warn">Pendiente de desplegar</Chip>}
                {!s.deployed && <Chip size="sm">Sin desplegar</Chip>}
                {s.pending && s.deployed && <span className="basis-full text-xs text-subtle">Vuelve a desplegarlo para que reciba las variables de IA.</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h3 className="text-sm font-semibold">Consumo del ciclo actual</h3>
        <p className="mt-0.5 text-xs text-subtle">Del {fmtDate(u.cycleStart)} al {fmtDate(u.cycleEnd)}</p>
        {u.requests === 0 ? (
          <div className="mt-2 rounded-lg border border-line">
            <EmptyState title="Todavía no hay consumo" description="Las peticiones de los servicios aparecerán aquí a medida que usen la clave." />
          </div>
        ) : (
          <>
            <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-2 text-sm">
              <div>
                <dt className="text-micro uppercase tracking-wide text-subtle">Peticiones</dt>
                <dd className="tnum">{NUM.format(u.requests)}</dd>
              </div>
              <div>
                <dt className="text-micro uppercase tracking-wide text-subtle">{conCoste ? 'Venta' : 'Importe'}</dt>
                <dd className="tnum">{money(u.saleCents)}</dd>
              </div>
              {conCoste && (
                <>
                  <div>
                    <dt className="text-micro uppercase tracking-wide text-subtle">Coste</dt>
                    <dd className="tnum">{money(u.costCents ?? 0)}</dd>
                  </div>
                  <div>
                    <dt className="text-micro uppercase tracking-wide text-subtle">Margen</dt>
                    <dd className="tnum">{money(u.saleCents - (u.costCents ?? 0))}</dd>
                  </div>
                </>
              )}
            </dl>

            <div className="mt-3 rounded-lg border border-line">
              {u.byModel.map((m, i) => (
                <div key={`${m.provider}:${m.model}`} className={cx('flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2', i > 0 && 'border-t border-line')}>
                  <div className="min-w-0 flex-1 basis-full sm:basis-auto">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="break-all font-mono text-xs">{m.model}</span>
                      <Chip size="sm">{PROVIDER_LABEL[m.provider]}</Chip>
                    </div>
                    <p className="mt-0.5 text-micro text-subtle tnum">
                      Entrada {NUM.format(m.tokensIn)} · caché {NUM.format(m.tokensCached)} · salida {NUM.format(m.tokensOut)} tokens
                    </p>
                  </div>
                  <span className="tnum text-xs text-subtle">{NUM.format(m.requests)} pet.</span>
                  {m.costCents !== undefined && <span className="tnum text-xs text-subtle">coste {money(m.costCents)}</span>}
                  <span className="tnum w-20 text-right text-sm">{money(m.saleCents)}</span>
                </div>
              ))}
            </div>

            {u.byDay.length > 0 && (
              <div className="mt-3 rounded-lg border border-line">
                {u.byDay.map((day, i) => (
                  <div key={day.day} className={cx('flex items-center gap-3 px-3 py-1.5 text-xs', i > 0 && 'border-t border-line')}>
                    <span className="flex-1 tnum">{day.day}</span>
                    <span className="tnum text-subtle">{NUM.format(day.requests)} pet.</span>
                    <span className="tnum w-20 text-right text-sm">{money(day.saleCents)}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </section>

      <section>
        <h3 className="text-sm font-semibold">Tarifas vigentes</h3>
        <p className="mt-0.5 text-xs text-subtle">
          Precio por millón de tokens.
          {d.pricesUpdatedAt ? ` Tarifa actualizada ${timeAgo(d.pricesUpdatedAt)}.` : ''}
        </p>
        {d.pricesNote && <p className="mt-1 text-xs text-subtle">{d.pricesNote}</p>}
        {d.prices.length > 0 && (
          <div className="mt-2 rounded-lg border border-line">
            <div className="hidden border-b border-line px-3 py-2 text-micro uppercase tracking-wide text-subtle sm:flex">
              <span className="flex-1">Modelo</span>
              <span className="w-24 text-right">Entrada</span>
              <span className="w-24 text-right">Entrada en caché</span>
              <span className="w-24 text-right">Salida</span>
            </div>
            {d.prices.map((p, i) => (
              <div key={`${p.provider}:${p.model}`} className={cx('flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2', i > 0 && 'border-t border-line')}>
                <div className="flex min-w-0 flex-1 basis-full flex-wrap items-center gap-1.5 sm:basis-auto">
                  <span className="break-all font-mono text-xs">{p.model}</span>
                  <Chip size="sm">{PROVIDER_LABEL[p.provider]}</Chip>
                  <span className="text-micro text-subtle">{p.currency}/M</span>
                </div>
                <span className="tnum text-sm sm:w-24 sm:text-right"><span className="text-xs text-subtle sm:hidden">Entrada </span>{fmtTarifa(p.inCentsMtok)}</span>
                <span className="tnum text-sm sm:w-24 sm:text-right"><span className="text-xs text-subtle sm:hidden">En caché </span>{fmtTarifa(p.cacheCentsMtok)}</span>
                <span className="tnum text-sm sm:w-24 sm:text-right"><span className="text-xs text-subtle sm:hidden">Salida </span>{fmtTarifa(p.outCentsMtok)}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      {d.canManage && (
        <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
          <Button variant="secondary" onClick={onRotar}>Renovar la clave</Button>
          <Button variant="danger" onClick={onDesactivar}>Desactivar la IA</Button>
        </div>
      )}
    </>
  );
}
