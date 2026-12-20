import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { AiModelAvailable, AiModelPrices, AiPriceSync, AiPriceSyncState } from '../../types';
import { cx, timeAgo } from '../../utils';
import { Button, Field, Toggle, useToast } from '../ui';
import { Carga, Cuerpo, ENLACE_TEXTO, Seccion } from './Seccion';

/**
 * «Cuánto ganas por modelo»: calculadora de beneficio para revender IA. El operador
 * escribe lo que le cuesta cada modelo en Google y el margen que quiere; la tarjeta
 * muestra el precio de venta y el beneficio, con una barra coste/beneficio. Es una
 * guía de precios (el PVP real se fija en el catálogo); no interviene en la factura.
 */
const COST_TYPES = [
  { key: 'out' as const, label: 'Salida', hint: 'Respuesta del modelo' },
  { key: 'in' as const, label: 'Entrada', hint: 'Prompt enviado' },
  { key: 'cache' as const, label: 'Caché', hint: 'Contexto en caché, con menor coste' },
];

const usdM = (n: number) => n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
/** «2026-12-20» → «20/12/2026» sin pasar por zonas horarias. */
const fechaIso = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return y && m && d ? `${d}/${m}/${y}` : day;
};
const CUR_SYM: Record<string, string> = { EUR: '€', USD: '$', GBP: '£' };

/** Texto de la fuente de la tarifa de un proveedor. */
function textoFuente(f: string): string {
  if (f === 'catálogo') return 'catálogo interno';
  if (f === 'propia') return 'fuente propia';
  return 'página oficial';
}

/** «Google: página oficial · Anthropic: página oficial»; sin desglose, solo la fuente de Gemini. */
function textoFuentes(r: AiPriceSync): string {
  if (!r.sources) return `fuente: ${textoFuente(r.source)}`;
  return `Google: ${textoFuente(r.sources.gemini)} · Anthropic: ${textoFuente(r.sources.anthropic)}`;
}

export function BeneficioModelos({ allowedModels }: { allowedModels: string[] }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['ai-model-prices'], queryFn: () => api.get<AiModelPrices>('/ai/gateway/prices') });
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});

  const save = useMutation({
    mutationFn: (model: string) => {
      const d = drafts[model] ?? EMPTY_DRAFT;
      const toCents = (v: string) => Math.max(0, Math.round((parseFloat(v.replace(',', '.')) || 0) * 100 * 100) / 100);
      return api.put(`/ai/gateway/prices/${encodeURIComponent(model)}`, {
        costCentsMtokIn: toCents(d.in), costCentsMtokCache: toCents(d.cache), costCentsMtokOut: toCents(d.out),
        marginPct: Math.max(0, Math.min(95, parseFloat(d.margin.replace(',', '.')) || 0)),
      });
    },
    onSuccess: () => { toast('Precio del modelo guardado', 'ok'); queryClient.invalidateQueries({ queryKey: ['ai-model-prices'] }); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const del = useMutation({
    mutationFn: (model: string) => api.del(`/ai/gateway/prices/${encodeURIComponent(model)}`),
    onSuccess: (_r, model: string) => {
      toast('Modelo restablecido a la tarifa automática', 'ok');
      setDrafts((prev) => { const next = { ...prev }; delete next[model]; return next; });
      queryClient.invalidateQueries({ queryKey: ['ai-model-prices'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  // Refresco de la tarifa: al terminar se tiran los borradores locales, porque si
  // no las tarjetas seguirían enseñando el coste viejo que el operador tecleó.
  const sync = useMutation({
    mutationFn: () => api.post<AiPriceSync>('/ai/gateway/prices/sync', {}),
    onSuccess: (r) => {
      setDrafts({});
      queryClient.invalidateQueries({ queryKey: ['ai-model-prices'] });
      if (!r.ok) return toast(r.error || 'No se ha podido actualizar la tarifa', 'err');
      const changed = r.added.length + r.updated.length;
      toast(changed ? `Tarifa actualizada (${changed} modelo${changed > 1 ? 's' : ''}, ${textoFuentes(r)})` : 'La tarifa ya estaba actualizada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const cfg = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api.put('/ai/gateway/prices/config', patch),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['ai-model-prices'] }),
    onError: (err: Error) => toast(err.message, 'err'),
  });
  // Permitir un modelo disponible: el servidor guarda su coste y lo añade a los
  // permitidos, así que cambian las dos consultas (precios y gateway).
  const allow = useMutation({
    mutationFn: (models: string[]) => api.post<{ allowed: string[] }>('/ai/gateway/prices/allow', { models }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ['ai-model-prices'] });
      queryClient.invalidateQueries({ queryKey: ['ai-gateway-config'] });
      const n = r.allowed.length;
      toast(n === 0 ? 'El modelo ya estaba permitido' : n === 1 ? `Modelo permitido: ${r.allowed[0]}` : `${n} modelos permitidos`, 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const cabecera = {
    id: 'margen',
    titulo: 'Beneficio por modelo',
    descripcion: (
      <>
        Coste de Google + margen = precio de venta. Es una guía: el precio que se cobra al cliente se fija en el producto de IA del{' '}
        <Link to="/catalog" className={ENLACE_TEXTO}>
          catálogo
        </Link>
        .
      </>
    ),
  };
  if (!q.data) {
    return (
      <Seccion {...cabecera}>
        <Carga listo={false} consulta={q} alto="h-40">
          {null}
        </Carga>
      </Seccion>
    );
  }
  const s = q.data.sync;
  const byModel = new Map(q.data.models.map((m) => [m.model, m]));
  const num = (v: string) => parseFloat(v.replace(',', '.')) || 0;
  const cur = (currency: string) => CUR_SYM[currency] ?? currency;
  const eurMd = (perM: number, currency = s.currency) =>
    `${perM.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} ${cur(currency)}/M`;
  const draftFor = (model: string): Draft => {
    const d = drafts[model];
    if (d) return d;
    const c = byModel.get(model);
    // céntimos/Mtok → unidades/Mtok redondeando a la millonésima: dividir entre 100
    // en coma flotante deja restos («0,0263689999…») en el campo de texto.
    const perM = (cents: number) => String(Math.round(cents * 1e4) / 1e6);
    return c
      ? { in: perM(c.cost_cents_mtok_in), cache: perM(c.cost_cents_mtok_cache), out: perM(c.cost_cents_mtok_out), margin: c.margin_pct ? String(c.margin_pct) : '' }
      : { ...EMPTY_DRAFT };
  };
  const setDraft = (model: string, patch: Partial<Draft>) =>
    setDrafts((prev) => ({ ...prev, [model]: { ...draftFor(model), ...patch } }));
  // Precio de venta para un margen sobre venta: precio = coste/(1−m/100). En €/M.
  const priceOf = (cost: number, margin: number): number | null => (cost > 0 && margin > 0 && margin < 100 ? cost / (1 - margin / 100) : null);

  // Solo Gemini: los modelos de Anthropic se editan en «Precios por modelo».
  const rows = (allowedModels.length ? allowedModels : q.data.models.map((m) => m.model)).filter((m) => !m.startsWith('claude-'));
  const disponibles = q.data.available;
  // Del aviso del último pase solo queda lo que no se ofrece ya más abajo con su precio.
  const yaVistos = new Set([...allowedModels, ...disponibles.map((m) => m.model)]);
  const otrosNuevos = (s.last?.discovered ?? []).filter((m) => !yaVistos.has(m));
  return (
    <Seccion {...cabecera}>
      <Cuerpo className="gap-4">
      <PriceSyncBar
        sync={s}
        otrosNuevos={otrosNuevos}
        onRefresh={() => sync.mutate()}
        refreshing={sync.isPending}
        onConfig={(patch) => cfg.mutate(patch)}
        savingConfig={cfg.isPending}
      />

      <ModelosDisponibles
        disponibles={disponibles}
        sync={s}
        onPermitir={(models) => allow.mutate(models)}
        enCurso={allow.isPending ? allow.variables ?? null : null}
      />

      {rows.length === 0 && (
        <p className="rounded-xl border border-line px-4 py-6 text-center text-xs leading-5 text-subtle">
          No hay modelos de Gemini permitidos. Añádelos en «Modelos permitidos», en la sección «Gateway de IA».
        </p>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {rows.map((model) => {
          const d = draftFor(model);
          const existing = byModel.get(model);
          const margin = num(d.margin);
          const costOut = num(d.out);
          const priceOut = priceOf(costOut, margin);
          const profitOut = priceOut != null ? priceOut - costOut : null;
          const costFrac = priceOut && priceOut > 0 ? Math.min(1, costOut / priceOut) : 1;
          const ref = q.data.list_usd[model];
          const currency = existing?.currency ?? s.currency;
          return (
            <div key={model} className="rounded-xl border border-line bg-bg/40 p-4">
              {/* Cabecera: modelo + beneficio como cifra protagonista. */}
              <div className="flex items-start justify-between gap-3">
                <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="font-mono text-sm">{model}</span>
                  {existing && (
                    <span
                      className={cx('rounded px-1.5 py-0.5 text-micro leading-none', existing.source === 'auto' ? 'bg-info/[.15] text-info' : 'bg-surface2 text-subtle')}
                      title={
                        existing.source === 'auto'
                          ? `Coste tomado de la tarifa de Google${existing.synced_at ? ` (${timeAgo(existing.synced_at)})` : ''}. Si se edita, se convierte en manual.`
                          : 'Coste fijado manualmente: la actualización automática no lo modifica. Restablece el modelo para volver al automático.'
                      }
                    >
                      {existing.source === 'auto' ? 'auto' : 'manual'}
                    </span>
                  )}
                </span>
                <div className="text-right">
                  {profitOut != null ? (
                    <>
                      <p className="tnum text-lg font-semibold leading-none text-ok">{eurMd(profitOut, currency)}</p>
                      <p className="mt-1 eyebrow text-subtle">beneficio en salida</p>
                    </>
                  ) : (
                    <p className="text-xs text-subtle">Indica el coste y el margen</p>
                  )}
                </div>
              </div>

              {/* Barra coste vs beneficio (sobre el precio de salida). */}
              <div className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-surface2" title="Reparto del precio de salida entre coste y beneficio">
                <div className="h-full bg-subtle/50" style={{ width: `${costFrac * 100}%` }} />
                <div className="h-full bg-ok" style={{ width: `${(1 - costFrac) * 100}%` }} />
              </div>
              <div className="mt-1 flex justify-between text-micro text-subtle">
                <span>Coste {costOut > 0 ? eurMd(costOut, currency) : '—'}</span>
                <span className="text-ok">Beneficio {profitOut != null ? eurMd(profitOut, currency) : '—'}</span>
              </div>

              {/* Margen: deslizador (simple) + valor exacto. */}
              <div className="mt-4 flex items-center gap-3">
                <span className="w-16 shrink-0 text-xs text-subtle">Margen</span>
                <input type="range" min={0} max={90} step={1} value={Math.min(90, Math.round(margin))} onChange={(e) => setDraft(model, { margin: e.target.value })} className="h-1.5 flex-1 accent-acc" />
                <div className="relative">
                  <input className="input h-8 w-16 tnum pr-6 text-right" inputMode="decimal" value={d.margin} onChange={(e) => setDraft(model, { margin: e.target.value })} placeholder="0" />
                  <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-xs text-subtle">%</span>
                </div>
              </div>

              {/* Coste → precio de venta, por tipo de token. */}
              <div className="mt-3 grid grid-cols-[64px_1fr_1fr] items-center gap-x-2 gap-y-1.5">
                <span />
                <span className="eyebrow text-subtle">Coste {cur(currency)}/M</span>
                <span className="text-right eyebrow text-subtle">Precio de venta</span>
                {COST_TYPES.map((t) => {
                  const price = priceOf(num(d[t.key]), margin);
                  return (
                    <Fragment key={t.key}>
                      <span className="text-xs text-subtle" title={t.hint}>{t.label}</span>
                      <input className="input h-8 tnum" inputMode="decimal" value={d[t.key]} onChange={(e) => setDraft(model, { [t.key]: e.target.value })} placeholder="0" />
                      <span className="tnum text-right text-sm text-acc-soft">{price == null ? '—' : eurMd(price, currency)}</span>
                    </Fragment>
                  );
                })}
              </div>

              {/* Precio de lista de Google (referencia en USD) para comparar con tu coste. */}
              {ref && (
                <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-micro text-subtle">
                  <span className="eyebrow">Lista Google ($/M)</span>
                  <span className="tnum">entrada {usdM(ref.in)}, caché {usdM(ref.cache)}, salida {usdM(ref.out)}</span>
                  <button className="tap text-acc-soft hover:underline" title="Copiar estos precios a los campos de coste (ajústalos al coste real en €)" aria-label="Copiar estos precios a los campos de coste (ajústalos al coste real en €)" onClick={() => setDraft(model, { in: String(ref.in), cache: String(ref.cache), out: String(ref.out) })}>usar</button>
                </div>
              )}

              <div className="mt-3 flex items-center justify-end gap-1 border-t border-line/60 pt-3">
                {existing && (
                  <button
                    className="mr-auto rounded p-1.5 text-subtle hover:text-err max-sm:p-2.5"
                    title={existing.source === 'manual' ? 'Descartar el coste manual y volver a la tarifa automática de Google' : 'Eliminar el coste guardado (la próxima actualización lo repondrá)'} aria-label={existing.source === 'manual' ? 'Descartar el coste manual y volver a la tarifa automática de Google' : 'Eliminar el coste guardado (la próxima actualización lo repondrá)'}
                    onClick={() => del.mutate(model)}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
                <Button size="sm" onClick={() => save.mutate(model)} loading={save.isPending && save.variables === model}>Guardar</Button>
              </div>
            </div>
          );
        })}
      </div>
      <p className="text-xs leading-5 text-subtle">
        «Lista Google» es la tarifa publicada en USD antes de convertir a {s.currency}; el coste real puede variar (precio vigente en <a href="https://ai.google.dev/gemini-api/docs/pricing" target="_blank" rel="noopener noreferrer" className="text-acc-soft hover:underline">ai.google.dev</a>).
      </p>
      </Cuerpo>
    </Seccion>
  );
}

/**
 * Estado de la autoactualización de la tarifa: cuándo se miró por última vez, de
 * dónde salió el precio y qué se quedó fuera. Lo que no se puede resolver solo
 * (un modelo sin tarifa publicada, un cambio de divisa sin red) se dice aquí en
 * vez de dejar que el margen mienta en silencio.
 */
function PriceSyncBar({
  sync,
  otrosNuevos,
  onRefresh,
  refreshing,
  onConfig,
  savingConfig,
}: {
  sync: AiPriceSyncState;
  /** Modelos nuevos del último pase que no figuran en «Modelos de Gemini disponibles». */
  otrosNuevos: string[];
  onRefresh: () => void;
  refreshing: boolean;
  onConfig: (patch: Record<string, unknown>) => void;
  savingConfig: boolean;
}) {
  // Ambos campos se escriben en un borrador y se envían al salir: cada tecla no
  // puede ser un PUT.
  const [fx, setFx] = useState('');
  const [margin, setMargin] = useState('');
  const last = sync.last;
  const failed = !!last && !last.ok;
  return (
    <div className="rounded-xl border border-line bg-bg/40 p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-sm font-medium">
            <RefreshCw size={14} className={cx('text-info', refreshing && 'animate-spin')} /> Actualización de la tarifa de Google y Anthropic
          </p>
          <p className="mt-1 text-xs text-subtle">
            {sync.lastAt ? (
              <>
                Última comprobación {timeAgo(sync.lastAt)}
                {last && last.ok && (
                  <>
                    {' '}· <span className="text-sub">{textoFuentes(last)}</span>
                    {/* Sin salida a internet el coste viene del catálogo interno: su fecha dice cómo de viejo es. */}
                    {(last.sources ? Object.values(last.sources).includes('catálogo') : last.source === 'catálogo') && <> (catálogo del {sync.catalogDate})</>}
                  </>
                )}
                {sync.auto && <>. Se repite automáticamente cada día.</>}
              </>
            ) : (
              <>Todavía no se ha comprobado. Se realizará automáticamente al iniciarse el ciclo diario, o puedes pulsar «Actualizar ahora».</>
            )}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Toggle checked={sync.auto} onChange={(v) => onConfig({ auto: v })} label="Actualizar la tarifa cada día" />
          <Button size="sm" variant="secondary" onClick={onRefresh} loading={refreshing}>Actualizar ahora</Button>
        </div>
      </div>

      {failed && <p className="mt-2 text-xs text-err">{last?.error}</p>}

      {last && last.ok && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-subtle">
          {!!last.updated.length && <span className="rounded bg-ok/[.15] px-2 py-0.5 text-ok">{last.updated.length} actualizado(s)</span>}
          {!!last.added.length && <span className="rounded bg-info/[.15] px-2 py-0.5 text-info">{last.added.length} nuevo(s)</span>}
          {!!last.manual.length && <span className="rounded bg-surface2 px-2 py-0.5" title={last.manual.join(', ')}>{last.manual.length} manual(es) (sin cambios)</span>}
          {!!last.missing.length && (
            <span className="rounded bg-warn/[.15] px-2 py-0.5 text-warn" title="El proveedor no publica tarifa por token para estos modelos; su coste se mantiene sin cambios">
              sin tarifa: {last.missing.join(', ')}
            </span>
          )}
        </div>
      )}

      {!!otrosNuevos.length && (
        <p className="mt-2 text-xs text-warn">
          Modelos nuevos con tarifa conocida: <span className="font-mono">{otrosNuevos.join(', ')}</span>. Añádelos en «Modelos permitidos» si quieres ofrecerlos.
        </p>
      )}

      <label className="mt-2 flex items-center gap-2 text-xs text-subtle">
        <input type="checkbox" className="h-4 w-4 shrink-0 accent-acc" checked={sync.autoAllow} onChange={(e) => onConfig({ autoAllow: e.target.checked })} disabled={savingConfig} />
        Permitir automáticamente los modelos nuevos que Google o Anthropic publiquen con tarifa conocida (en caso contrario, solo se notifica)
      </label>

      {/* Los dos ajustes que la automatización no puede adivinar. */}
      <div className="mt-3 grid gap-3 border-t border-line/60 pt-3 sm:grid-cols-2">
        <Field label={`Cambio 1 USD → ${sync.currency}`} hint={sync.fxAt ? `Referencia del BCE, ${timeAgo(sync.fxAt)}` : 'Sin tipo de cambio guardado; indícalo si el servidor no tiene acceso a internet'}>
          <input
            className="input h-8 tnum"
            inputMode="decimal"
            value={fx}
            onChange={(e) => setFx(e.target.value)}
            onBlur={() => {
              const v = parseFloat(fx.replace(',', '.'));
              if (fx.trim() && v > 0) onConfig({ fxRate: v });
              setFx('');
            }}
            placeholder={sync.fxRate ? String(sync.fxRate) : '0,92'}
            disabled={savingConfig}
          />
        </Field>
        <Field label="Margen para modelos nuevos" hint="Se aplica a los modelos que aparezcan; los que ya tienen margen lo conservan">
          <div className="relative">
            <input
              className="input h-8 tnum pr-6"
              inputMode="decimal"
              value={margin}
              onChange={(e) => setMargin(e.target.value)}
              onBlur={() => {
                const v = parseFloat(margin.replace(',', '.'));
                if (margin.trim() && v >= 0 && v <= 95 && v !== sync.defaultMarginPct) onConfig({ defaultMarginPct: v });
                setMargin('');
              }}
              placeholder={String(sync.defaultMarginPct)}
              disabled={savingConfig}
            />
            <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-xs text-subtle">%</span>
          </div>
        </Field>
      </div>
    </div>
  );
}

/**
 * Modelos de Gemini con tarifa conocida que todavía no están permitidos, con su
 * precio a la vista. Un modelo nuevo de Google aparece aquí sin que nadie tenga
 * que buscar su nombre ni su tarifa; permitirlo sigue siendo decisión del operador.
 */
function ModelosDisponibles({
  disponibles,
  sync,
  onPermitir,
  enCurso,
}: {
  disponibles: AiModelAvailable[];
  sync: AiPriceSyncState;
  onPermitir: (models: string[]) => void;
  /** Modelos de la petición en curso; null si no hay ninguna. */
  enCurso: string[] | null;
}) {
  if (!disponibles.length) return null;
  const fx = sync.currency === 'USD' ? 1 : sync.fxRate;
  const simbolo = CUR_SYM[sync.currency] ?? sync.currency;
  const origen = (m: AiModelAvailable) =>
    `${m.source === 'catálogo' ? 'Tarifa del catálogo interno' : m.source === 'propia' ? 'Tarifa de la fuente propia' : 'Tarifa oficial de Google'} del ${fechaIso(m.date)}`;
  const tarifa = (p: { in: number; cache: number; out: number }, k = 1) => `entrada ${usdM(p.in * k)} · caché ${usdM(p.cache * k)} · salida ${usdM(p.out * k)}`;
  const todos = disponibles.map((m) => m.model);
  return (
    <div className="rounded-xl border border-info/30 bg-info/[.06] p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <p className="text-sm font-medium">Modelos de Gemini disponibles ({disponibles.length})</p>
          <p className="mt-1 text-xs leading-5 text-subtle">
            Tienen tarifa conocida y todavía no están permitidos. Al permitir un modelo se guarda su coste y se le aplica el margen para modelos nuevos ({sync.defaultMarginPct} %).
          </p>
        </div>
        {disponibles.length > 1 && (
          <Button size="sm" variant="secondary" onClick={() => onPermitir(todos)} loading={enCurso?.length === todos.length} disabled={!!enCurso}>
            Permitir todos
          </Button>
        )}
      </div>
      <div className="mt-2 divide-y divide-line/60">
        {disponibles.map((m) => (
          <div key={m.model} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 py-2.5">
            <div className="min-w-0 flex-1 basis-48">
              <p className="break-all font-mono text-sm">{m.model}</p>
              <p className="mt-0.5 text-micro text-subtle">{origen(m)}</p>
              {m.listed === false && <p className="mt-0.5 text-micro text-warn">No figura en la lista de modelos de la clave de Gemini.</p>}
            </div>
            <div className="min-w-0 flex-1 basis-64 text-xs text-sub">
              <p>
                <span className="eyebrow text-subtle">Lista $/M</span> <span className="tnum">{tarifa(m.usd)}</span>
              </p>
              {fx != null && (
                <p className="mt-0.5">
                  <span className="eyebrow text-subtle">Coste {simbolo}/M</span> <span className="tnum">{tarifa(m.usd, fx)}</span>
                </p>
              )}
              {m.usd.long && (
                <p className="mt-0.5 text-micro text-subtle">
                  Desde {m.usd.long.threshold.toLocaleString('es-ES')} tokens de entrada, en $/M: <span className="tnum">{tarifa(m.usd.long)}</span>
                </p>
              )}
            </div>
            <Button size="sm" onClick={() => onPermitir([m.model])} loading={enCurso?.length === 1 && enCurso[0] === m.model} disabled={!!enCurso}>
              Permitir
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}

interface Draft { in: string; cache: string; out: string; margin: string }
const EMPTY_DRAFT: Draft = { in: '', cache: '', out: '', margin: '' };
