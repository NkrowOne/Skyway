import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Pencil } from 'lucide-react';
import { api } from '../../api';
import { Button, Chip, ErrorState, Field, Modal, Segmented, Skeleton, useToast } from '../ui';
import { AiBillingMode, AiModelPriceFull, AiModelPricesFull, AiProvidersConfig, AnthropicLoadResult, PROVIDER_LABEL } from '../../aitypes';
import { cx, fmtDate } from '../../utils';

/** Céntimos por millón de tokens → unidades de moneda por millón, como texto editable. */
const perM = (cents: number | null | undefined) => (cents == null ? '' : String(Math.round(cents * 1e4) / 1e6));
/** Texto «1,25» (unidades/M) → céntimos/M; vacío = null. */
const toCents = (v: string): number | null => {
  const t = v.trim().replace(',', '.');
  if (t === '') return null;
  const n = parseFloat(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100 * 1e4) / 1e4 : null;
};
const fmtPerM = (cents: number | null | undefined) =>
  cents == null ? '—' : (cents / 100).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const centsOrNull = (v: string) => {
  const t = v.trim().replace(',', '.');
  if (t === '') return null;
  const n = parseFloat(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};
const intOrNull = (v: string) => {
  const n = parseInt(v.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Ajustes de IA de Contabilidad que añade el segundo proveedor: clave de
 * Anthropic, modo de cobro general, valores por defecto de las cuentas, betas
 * permitidas y la tabla de precios por modelo con «Cargar tarifas de Anthropic».
 */
export function AiProvidersSettings() {
  return (
    <>
      <ProvidersCard />
      <div className="mt-5">
        <ModelPricesTable />
      </div>
    </>
  );
}

function ProvidersCard() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['ai-gateway-config'], queryFn: () => api.get<AiProvidersConfig>('/ai/gateway/config') });
  const [key, setKey] = useState('');
  const [mode, setMode] = useState<AiBillingMode>('catalog');
  const [betas, setBetas] = useState('');
  const [maxKeys, setMaxKeys] = useState('10');
  const [accBudget, setAccBudget] = useState('');
  const [accRpm, setAccRpm] = useState('');
  const [keyBudget, setKeyBudget] = useState('');
  const [keyRpm, setKeyRpm] = useState('');
  useEffect(() => {
    const d = q.data;
    if (!d) return;
    setMode(d.billingMode);
    setBetas(d.anthropicBetas.join(', '));
    setMaxKeys(String(d.accountDefaults.maxKeys));
    setAccBudget(d.accountDefaults.accountBudgetCents != null ? String(d.accountDefaults.accountBudgetCents / 100) : '');
    setAccRpm(d.accountDefaults.accountRateRpm != null ? String(d.accountDefaults.accountRateRpm) : '');
    setKeyBudget(d.accountDefaults.keyBudgetCents != null ? String(d.accountDefaults.keyBudgetCents / 100) : '');
    setKeyRpm(d.accountDefaults.keyRateRpm != null ? String(d.accountDefaults.keyRateRpm) : '');
  }, [q.data]);

  const save = useMutation({
    mutationFn: () => {
      const payload: Record<string, unknown> = {
        billingMode: mode,
        anthropicBetas: betas.split(',').map((b) => b.trim()).filter(Boolean),
        accountDefaults: {
          maxKeys: intOrNull(maxKeys) ?? 10,
          accountBudgetCents: centsOrNull(accBudget),
          accountRateRpm: intOrNull(accRpm),
          keyBudgetCents: centsOrNull(keyBudget),
          keyRateRpm: intOrNull(keyRpm),
        },
      };
      if (key.trim()) payload.anthropicApiKey = key.trim();
      return api.put('/ai/gateway/config', payload);
    },
    onSuccess: () => {
      toast('Ajustes de IA guardados', 'ok');
      setKey('');
      queryClient.invalidateQueries({ queryKey: ['ai-gateway-config'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (q.isLoading) return <Skeleton className="h-48 w-full" />;
  if (q.isError || !q.data) return <div className="card"><ErrorState title="No se han podido cargar los ajustes de IA" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} /></div>;
  const d = q.data;
  return (
    <section className="card p-5">
      <h2 className="text-base font-semibold">Anthropic y modo de cobro</h2>
      <p className="mt-1 max-w-2xl text-xs text-subtle">
        La misma clave <span className="font-mono">skai_…</span> de cada cuenta sirve para Gemini y para Anthropic (<span className="font-mono">/gw/anthropic</span>). Anthropic se cobra siempre por coste del proveedor más el margen de cada modelo.
      </p>
      <div className="mt-4 grid gap-3">
        <Field label="Clave de Anthropic (API key)" hint={d.hasAnthropicKey ? 'Ya configurada; si se deja vacío, no cambia' : 'Necesaria para servir los modelos de Anthropic'}>
          <input className="input font-mono" type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={d.hasAnthropicKey ? '•••••••• configurada' : 'sk-ant-…'} autoComplete="off" />
        </Field>
        <Field label="Modo de cobro de Gemini" group hint="Catálogo: medidores de tokens y productos del catálogo. Coste + margen: coste del proveedor por modelo más su margen, con una línea por modelo en la factura. Cada cuenta puede tener el suyo.">
          <Segmented<AiBillingMode>
            value={mode}
            onChange={setMode}
            label="Modo de cobro de Gemini"
            size="sm"
            options={[
              { key: 'catalog', label: 'Catálogo' },
              { key: 'cost_plus', label: 'Coste + margen' },
            ]}
          />
        </Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Claves por cuenta" hint="Máximo de claves sin revocar">
            <input className="input tnum" inputMode="numeric" value={maxKeys} onChange={(e) => setMaxKeys(e.target.value)} />
          </Field>
          <Field label="Presupuesto mensual por cuenta" hint="Si se deja vacío, no hay límite">
            <input className="input tnum" inputMode="decimal" value={accBudget} onChange={(e) => setAccBudget(e.target.value)} placeholder="Sin límite" />
          </Field>
          <Field label="Límite por cuenta (pet./min)" hint="Si se deja vacío, no hay límite">
            <input className="input tnum" inputMode="numeric" value={accRpm} onChange={(e) => setAccRpm(e.target.value)} placeholder="Sin límite" />
          </Field>
          <Field label="Presupuesto de una clave nueva" hint="Se aplica a las claves que crea el propietario">
            <input className="input tnum" inputMode="decimal" value={keyBudget} onChange={(e) => setKeyBudget(e.target.value)} placeholder="Sin límite" />
          </Field>
          <Field label="Límite de una clave nueva (pet./min)" hint="Se aplica a las claves que crea el propietario">
            <input className="input tnum" inputMode="numeric" value={keyRpm} onChange={(e) => setKeyRpm(e.target.value)} placeholder="Sin límite" />
          </Field>
        </div>
        <Field label="Betas de Anthropic permitidas" hint="Separadas por comas. Cualquier otra beta se rechaza, porque puede cambiar el precio sin que el uso lo refleje.">
          <input className="input font-mono text-xs" value={betas} onChange={(e) => setBetas(e.target.value)} spellCheck={false} autoCapitalize="none" />
        </Field>
      </div>
      <div className="mt-3 flex justify-end">
        <Button size="sm" onClick={() => save.mutate()} loading={save.isPending}>Guardar</Button>
      </div>
    </section>
  );
}

/** Origen de la tarifa de una fila con tarifa de lista, para el subtítulo. */
function subtituloTarifa(m: AiModelPriceFull): string {
  const ls = m.list_source;
  if (!ls) return '';
  const proveedor = ls.provider === 'anthropic' ? 'Anthropic' : 'Google';
  const origen =
    ls.source === 'catálogo' ? `Tarifa del catálogo interno de ${proveedor}`
    : ls.source === 'propia' ? `Tarifa de la fuente propia (${proveedor})`
    : ls.source ? `Tarifa oficial de ${proveedor}`
    : `Tarifa de ${proveedor}`;
  const cambio = `1 USD = ${ls.fxRate} ${ls.currency}`;
  const cola = m.source === 'auto' ? ' · actualización automática' : m.list_loaded_at ? ` · cargada el ${fmtDate(m.list_loaded_at)}` : '';
  return `${origen} del ${fmtIso(ls.date)} · ${cambio}${cola}`;
}

function ModelPricesTable() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['ai-model-prices'], queryFn: () => api.get<AiModelPricesFull>('/ai/gateway/prices') });
  const [fx, setFx] = useState('');
  const [margin, setMargin] = useState('');
  const [editing, setEditing] = useState<AiModelPriceFull | null>(null);

  const load = useMutation({
    mutationFn: () => {
      // Sin tipo de cambio escrito, el servidor usa el de referencia del BCE.
      const body: Record<string, unknown> = {};
      const fxRate = parseFloat(fx.trim().replace(',', '.'));
      if (fx.trim() && Number.isFinite(fxRate)) body.fxRate = fxRate;
      const m = parseFloat(margin.trim().replace(',', '.'));
      if (margin.trim() && Number.isFinite(m)) body.marginPct = m;
      return api.post<AnthropicLoadResult>('/ai/gateway/prices/anthropic/load', body);
    },
    onSuccess: (r) => {
      toast(`Tarifas de Anthropic cargadas (${r.loaded.length} modelos, 1 USD = ${r.fxRate} ${r.currency})`, 'ok');
      queryClient.invalidateQueries({ queryKey: ['ai-model-prices'] });
      queryClient.invalidateQueries({ queryKey: ['ai-gateway-config'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (q.isLoading) return <Skeleton className="h-40 w-full" />;
  if (q.isError || !q.data) return <div className="card"><ErrorState title="No se han podido cargar los precios por modelo" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} /></div>;
  const d = q.data;
  // Opcional: vacío = automático (BCE). Si se escribe, tiene que ser un número positivo.
  const fxNum = parseFloat(fx.replace(',', '.'));
  const fxOk = !fx.trim() || (Number.isFinite(fxNum) && fxNum > 0);
  const models = [...d.models].sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));

  return (
    <section className="card overflow-hidden">
      <div className="border-b border-line p-5">
        <h2 className="text-base font-semibold">Precios por modelo</h2>
        <p className="mt-1 max-w-2xl text-xs text-subtle">
          Coste del proveedor por millón de tokens en la moneda de facturación ({d.billing_currency}). Con coste + margen, el precio de venta es coste / (1 − margen), el mismo margen sobre la venta que en «Beneficio por modelo». Un modelo sin precio no se sirve.
        </p>
        <div className="mt-4 flex flex-wrap items-end gap-3 rounded-lg border border-line p-3">
          <div className="min-w-0 basis-full text-xs text-subtle">
            Las tarifas de Anthropic se leen de su página oficial de precios (con el catálogo interno del {fmtIso(d.anthropic_list_date)} como respaldo) y se mantienen al día automáticamente cada día. Este botón fuerza una carga ahora y añade los modelos a la lista permitida. Sobrescribe el coste de esos modelos y conserva su margen. El tipo de cambio es opcional: sin indicarlo se usa el de referencia del BCE.
          </div>
          <Field label={`Tipo de cambio (1 USD en ${d.billing_currency})`}>
            <input className="input h-9 w-36 tnum" inputMode="decimal" value={fx} onChange={(e) => setFx(e.target.value)} placeholder="Automático (BCE)" />
          </Field>
          <Field label="Margen de los modelos nuevos (%)">
            <input className="input h-9 w-28 tnum" inputMode="decimal" value={margin} onChange={(e) => setMargin(e.target.value)} placeholder={String(d.sync.defaultMarginPct)} />
          </Field>
          <Button size="sm" onClick={() => load.mutate()} loading={load.isPending} disabled={!fxOk}><Download size={13} /> Cargar tarifas de Anthropic</Button>
        </div>
      </div>

      <div className="hidden border-b border-line px-4 py-2 text-micro uppercase tracking-wide text-subtle lg:flex">
        <span className="flex-1">Modelo</span>
        <span className="w-20 text-right">Entrada</span>
        <span className="w-20 text-right">Caché leída</span>
        <span className="w-24 text-right">Caché 5 min / 1 h</span>
        <span className="w-20 text-right">Salida</span>
        <span className="w-16 text-right">Margen</span>
        <span className="w-10" />
      </div>
      {models.length === 0 ? (
        <p className="px-4 py-8 text-center text-xs text-subtle">No hay precios por modelo. Carga las tarifas de Anthropic o actualiza la tarifa de Google.</p>
      ) : (
        models.map((m, i) => (
          <div key={m.model} className={cx('flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3', i > 0 && 'border-t border-line')}>
            <div className="min-w-0 flex-1 basis-full lg:basis-auto">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="break-all font-mono text-sm">{m.model}</span>
                <Chip size="sm">{PROVIDER_LABEL[m.provider] ?? m.provider}</Chip>
                <span className="text-micro text-subtle">{m.currency}/M</span>
              </div>
              <p className="mt-0.5 text-micro text-subtle">
                {m.list_source
                  ? subtituloTarifa(m)
                  : m.source === 'auto'
                    ? 'Tarifa de Google (actualización automática)'
                    : 'Coste introducido manualmente'}
                {m.long_threshold_tokens ? ` · tramo largo desde ${m.long_threshold_tokens.toLocaleString('es-ES')} tokens (${fmtPerM(m.long_cost_cents_mtok_in)} / ${fmtPerM(m.long_cost_cents_mtok_out)})` : ''}
              </p>
            </div>
            <span className="tnum text-sm lg:w-20 lg:text-right"><span className="text-xs text-subtle lg:hidden">Entrada </span>{fmtPerM(m.cost_cents_mtok_in)}</span>
            <span className="tnum text-sm lg:w-20 lg:text-right"><span className="text-xs text-subtle lg:hidden">Caché leída </span>{fmtPerM(m.cost_cents_mtok_cache)}</span>
            <span className="tnum text-sm lg:w-24 lg:text-right"><span className="text-xs text-subtle lg:hidden">Caché escrita </span>{fmtPerM(m.cost_cents_mtok_cache_write_5m)} / {fmtPerM(m.cost_cents_mtok_cache_write_1h)}</span>
            <span className="tnum text-sm lg:w-20 lg:text-right"><span className="text-xs text-subtle lg:hidden">Salida </span>{fmtPerM(m.cost_cents_mtok_out)}</span>
            <span className="tnum text-sm lg:w-16 lg:text-right"><span className="text-xs text-subtle lg:hidden">Margen </span>{m.margin_pct} %</span>
            <span className="lg:w-10 lg:text-right">
              <button className="rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5" title="Editar el precio" aria-label={`Editar el precio de ${m.model}`} onClick={() => setEditing(m)}><Pencil size={14} /></button>
            </span>
          </div>
        ))
      )}
      <p className="border-t border-line px-4 py-2.5 text-xs text-subtle">
        Si la escritura de caché no tiene precio propio, se cobra a 1,25 veces la entrada (5 min) o 2 veces la entrada (1 h).
      </p>
      {editing && <PriceEditor price={editing} onClose={() => setEditing(null)} />}
    </section>
  );
}

/** «2026-11-03» → «3/11/2026» sin pasar por zonas horarias. */
function fmtIso(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return y && m && d ? `${d}/${m}/${y}` : day;
}

function PriceEditor({ price, onClose }: { price: AiModelPriceFull; onClose: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [f, setF] = useState({
    in: perM(price.cost_cents_mtok_in),
    cache: perM(price.cost_cents_mtok_cache),
    out: perM(price.cost_cents_mtok_out),
    w5: perM(price.cost_cents_mtok_cache_write_5m),
    w1: perM(price.cost_cents_mtok_cache_write_1h),
    margin: String(price.margin_pct),
    threshold: price.long_threshold_tokens != null ? String(price.long_threshold_tokens) : '',
    lin: perM(price.long_cost_cents_mtok_in),
    lcache: perM(price.long_cost_cents_mtok_cache),
    lout: perM(price.long_cost_cents_mtok_out),
    lw5: perM(price.long_cost_cents_mtok_cache_write_5m),
    lw1: perM(price.long_cost_cents_mtok_cache_write_1h),
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF((p) => ({ ...p, [k]: e.target.value }));
  const save = useMutation({
    mutationFn: () =>
      api.put(`/ai/gateway/prices/${encodeURIComponent(price.model)}`, {
        costCentsMtokIn: toCents(f.in) ?? 0,
        costCentsMtokCache: toCents(f.cache) ?? 0,
        costCentsMtokOut: toCents(f.out) ?? 0,
        marginPct: Math.max(0, Math.min(95, parseFloat(f.margin.replace(',', '.')) || 0)),
        currency: price.currency,
        costCentsMtokCacheWrite5m: toCents(f.w5),
        costCentsMtokCacheWrite1h: toCents(f.w1),
        longThresholdTokens: intOrNull(f.threshold),
        longCostCentsMtokIn: toCents(f.lin),
        longCostCentsMtokCache: toCents(f.lcache),
        longCostCentsMtokOut: toCents(f.lout),
        longCostCentsMtokCacheWrite5m: toCents(f.lw5),
        longCostCentsMtokCacheWrite1h: toCents(f.lw1),
      }),
    onSuccess: () => {
      toast('Precio del modelo guardado', 'ok');
      queryClient.invalidateQueries({ queryKey: ['ai-model-prices'] });
      onClose();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const cur = `${price.currency}/M`;
  const input = (k: keyof typeof f, placeholder = '') => <input className="input tnum" inputMode="decimal" value={f[k]} onChange={set(k)} placeholder={placeholder} />;
  return (
    <Modal open onClose={onClose} title={`Precio de ${price.model}`} wide>
      <div className="flex flex-col gap-3.5">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Field label={`Entrada (${cur})`}>{input('in')}</Field>
          <Field label={`Caché leída (${cur})`}>{input('cache')}</Field>
          <Field label={`Salida (${cur})`}>{input('out')}</Field>
          <Field label={`Caché escrita 5 min (${cur})`} hint="Vacío: 1,25 × entrada">{input('w5')}</Field>
          <Field label={`Caché escrita 1 h (${cur})`} hint="Vacío: 2 × entrada">{input('w1')}</Field>
          <Field label="Margen sobre la venta (%)">{input('margin', '0')}</Field>
        </div>
        <div className="rounded-lg border border-line p-3">
          <p className="text-sm font-medium">Tramo de contexto largo</p>
          <p className="mt-0.5 text-xs text-subtle">Se aplica a toda la llamada cuando su entrada (sin caché, leída y escrita) supera el umbral. Vacío: sin tramo.</p>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Field label="Umbral (tokens de entrada)">{input('threshold', '100000')}</Field>
            <Field label={`Entrada (${cur})`}>{input('lin')}</Field>
            <Field label={`Salida (${cur})`}>{input('lout')}</Field>
            <Field label={`Caché leída (${cur})`}>{input('lcache')}</Field>
            <Field label={`Caché escrita 5 min (${cur})`}>{input('lw5')}</Field>
            <Field label={`Caché escrita 1 h (${cur})`}>{input('lw1')}</Field>
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button onClick={() => save.mutate()} loading={save.isPending}>Guardar</Button>
        </div>
      </div>
    </Modal>
  );
}
