import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import { api } from '../../api';
import { Button, ErrorState, Field, Segmented, Skeleton, Toggle, useToast } from '../ui';
import { AiUsageByModel, DateRangeFields, useDateRange } from './AiUsageTable';
import { AiBillingMode, BILLING_MODE_LABEL, WorkspaceAiSettings } from '../../aitypes';
import type { AiUsoDesglosado } from '../../cuenta';
import { AiDesglose } from './AiDesglose';
import { fmtMoney } from '../../utils';

type ModeChoice = 'global' | AiBillingMode;

/**
 * IA de una cuenta: activación, modo de cobro propio, presupuesto y ritmo de la
 * cuenta (suma de sus claves) y su consumo por modelo, por clave y por día.
 * El propietario recibe el consumo sin costes (precio de venta). Solo la administración
 * cambia los ajustes; el propietario ve el estado y el consumo.
 */
export function WorkspaceAiSection({ workspaceId, currency, isAdmin }: { workspaceId: string; currency: string; isAdmin: boolean }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['ws-ai', workspaceId], queryFn: () => api.get<WorkspaceAiSettings>(`/workspaces/${workspaceId}/ai/settings`) });
  const range = useDateRange();
  const usage = useQuery({
    queryKey: ['ws-ai-usage', workspaceId, range.from, range.to],
    queryFn: () => api.get<AiUsoDesglosado>(`/workspaces/${workspaceId}/ai/usage?from=${range.from}&to=${range.to}`),
  });
  const [mode, setMode] = useState<ModeChoice>('global');
  const [budget, setBudget] = useState('');
  const [rpm, setRpm] = useState('');
  useEffect(() => {
    if (!q.data) return;
    setMode(q.data.billingMode ?? 'global');
    setBudget(q.data.budgetCentsMonth != null ? String(q.data.budgetCentsMonth / 100) : '');
    setRpm(q.data.rateLimitRpm != null ? String(q.data.rateLimitRpm) : '');
  }, [q.data]);

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api.put<WorkspaceAiSettings>(`/workspaces/${workspaceId}/ai/settings`, patch),
    onSuccess: () => {
      toast('Ajustes de IA guardados', 'ok');
      queryClient.invalidateQueries({ queryKey: ['ws-ai', workspaceId] });
      queryClient.invalidateQueries({ queryKey: ['ws-keys', workspaceId] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const s = q.data;
  const money = (c: number) => fmtMoney(c, currency);
  const saveLimits = () => {
    const b = budget.trim();
    const r = rpm.trim();
    save.mutate({
      billingMode: mode === 'global' ? null : mode,
      budgetCentsMonth: b === '' ? null : Math.max(0, Math.round((parseFloat(b.replace(',', '.')) || 0) * 100)),
      rateLimitRpm: r === '' ? null : Math.max(1, Math.round(Number(r) || 1)),
    });
  };

  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line px-4 py-3">
        <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold"><Sparkles size={15} className="shrink-0 text-acc-soft" /> IA de la cuenta</h2>
        {s && isAdmin && (
          <div className="flex items-center gap-2 text-sm">
            <span className="text-xs text-subtle">{s.enabled ? 'Activada' : 'Desactivada'}</span>
            <Toggle checked={s.enabled} onChange={(v) => save.mutate({ enabled: v })} disabled={save.isPending} label="Activar la IA para esta cuenta" />
          </div>
        )}
      </div>

      {q.isLoading ? (
        <Skeleton className="m-4 h-20" />
      ) : q.isError || !s ? (
        <ErrorState compact title="No se han podido cargar los ajustes de IA" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : (
        <div className="flex flex-col gap-4 p-4">
          {!s.enabled && (
            <p className="text-xs text-subtle">La IA está desactivada: las claves de la cuenta reciben un error y el propietario no puede crear claves nuevas.</p>
          )}
          {s.enabled && s.effectiveBillingMode === 'catalog' && !s.catalogReady && (
            <p className="rounded-lg bg-warn/[.08] px-3 py-2 text-xs text-warn">
              La cuenta se cobra por catálogo, pero no está suscrita a los tres productos de IA (entrada, caché y salida). El gateway rechaza las peticiones de Gemini hasta que lo esté. Los modelos de Anthropic y de OpenAI se cobran siempre por coste y margen.
            </p>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-lg border border-line p-3">
              <p className="text-xs text-subtle">Venta del ciclo</p>
              <p className="mt-1 tnum text-lg font-semibold">{money(s.spendCentsCycle)}</p>
              <p className="mt-0.5 text-xs text-subtle tnum">{s.effectiveBudgetCentsMonth != null ? `de ${money(s.effectiveBudgetCentsMonth)} de presupuesto` : 'sin presupuesto de cuenta'}</p>
            </div>
            <div className="rounded-lg border border-line p-3">
              <p className="text-xs text-subtle">Claves activas</p>
              <p className="mt-1 tnum text-lg font-semibold">{s.liveKeys} / {s.maxKeys}</p>
              <p className="mt-0.5 text-xs text-subtle">{s.effectiveRateLimitRpm != null ? `${s.effectiveRateLimitRpm} pet./min para toda la cuenta` : 'sin límite de ritmo de cuenta'}</p>
            </div>
            <div className="rounded-lg border border-line p-3">
              <p className="text-xs text-subtle">Modo de cobro</p>
              <p className="mt-1 text-sm font-medium">{BILLING_MODE_LABEL[s.effectiveBillingMode]}</p>
              <p className="mt-0.5 text-xs text-subtle">{s.billingMode ? 'Propio de la cuenta' : 'El general de Contabilidad'}</p>
            </div>
          </div>

          {isAdmin && (
            <div className="flex flex-col gap-3 rounded-lg border border-line p-3">
              <Field label="Modo de cobro de Gemini" group>
                <Segmented<ModeChoice>
                  value={mode}
                  onChange={setMode}
                  label="Modo de cobro de Gemini"
                  size="sm"
                  options={[
                    { key: 'global', label: `General (${s.globalBillingMode === 'catalog' ? 'catálogo' : 'coste + margen'})` },
                    { key: 'catalog', label: 'Catálogo' },
                    { key: 'cost_plus', label: 'Coste + margen' },
                  ]}
                />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={`Presupuesto mensual de la cuenta (${currency})`} hint="Suma de todas sus claves. Si se deja vacío, se aplica el valor por defecto.">
                  <input className="input tnum" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="Por defecto" />
                </Field>
                <Field label="Límite de la cuenta (pet./min)" hint="Suma de todas sus claves. Si se deja vacío, se aplica el valor por defecto.">
                  <input className="input tnum" inputMode="numeric" value={rpm} onChange={(e) => setRpm(e.target.value)} placeholder="Por defecto" />
                </Field>
              </div>
              <div className="flex justify-end">
                <Button size="sm" onClick={saveLimits} loading={save.isPending}>Guardar</Button>
              </div>
            </div>
          )}

          <div className="overflow-hidden rounded-lg border border-line">
            <div className="flex flex-wrap items-end justify-between gap-3 border-b border-line px-4 py-3">
              <h3 className="text-sm font-semibold">Consumo por modelo</h3>
              <DateRangeFields range={range} />
            </div>
            {usage.isLoading ? (
              <Skeleton className="m-4 h-14" />
            ) : usage.isError || !usage.data ? (
              <ErrorState compact title="No se ha podido cargar el consumo" error={usage.error} onRetry={() => usage.refetch()} retrying={usage.isFetching} />
            ) : (
              <AiUsageByModel data={usage.data} showCost={isAdmin} />
            )}
          </div>

          {usage.data && !usage.isError && <AiDesglose data={usage.data} from={range.from} to={range.to} showCost={isAdmin} />}
        </div>
      )}
    </section>
  );
}
