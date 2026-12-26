import { useMemo, useState } from 'react';
import { useLatched } from '../hooks';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArchiveRestore, ArrowLeft, Pencil, Plus, Store, Trash2, Zap } from 'lucide-react';
import { api } from '../api';
import { Button, Chip, ConfirmModal, EmptyState, ErrorState, Field, Modal, Skeleton, Toggle, useToast } from '../components/ui';
import { BillingModel, Plan, Product, ProductCategory, UsageMeter } from '../types';
import {
  BorradorProvision,
  Errores,
  LaunchOptions,
  PROVISION_KIND_LABEL,
  CATEGORIA_LABEL,
  CATEGORIA_ORDEN,
  ProvisionKind,
  agruparPorCategoria,
  borradorProvision,
  cobroDe,
  provisionDe,
  provisionDeBorrador,
  textoActiva,
} from '../lanzamiento';
import { cx, EMPTY_LIST, fmtMoney, fmtNum } from '../utils';

const MODELS: Record<BillingModel, string> = { flat_one_off: 'Pago único', subscription: 'Cuota', metered: 'Por uso', tiered: 'Por tramos' };
/** Explicación de cada modelo de precio (se muestra bajo el selector, para que quede claro cómo se cobra). */
const MODEL_HELP: Record<BillingModel, string> = {
  flat_one_off: 'Pago único: se cobra una sola vez. En una cuenta se añade con «Pago único» y aparece una vez en la próxima factura (no se repite).',
  subscription: 'Cuota: importe fijo que se cobra cada mes o cada año mientras esté activa.',
  metered: 'Por uso: se cobra según el consumo medido en el ciclo (tokens de IA, CPU·h, unidades, etc.), con un precio por unidad.',
  tiered: 'Por tramos: el precio por unidad cambia según el volumen consumido (progresivo o por volumen).',
};
/** Explicación de los medidores de infraestructura (se muestra bajo el selector). */
const METER_HELP: Partial<Record<UsageMeter, string>> = {
  cpu_core_hour: 'Núcleo·h: 1 núcleo al 100 % durante 1 hora. Mide el uso para facturar; no es un límite.',
  mem_gb_hour: 'GB·h: 1 GB de RAM ocupado durante 1 hora. Mide el uso para facturar; no es un límite.',
  cpu_core_hour_overage:
    'Núcleo·h (1 núcleo al 100 % durante 1 hora) que la cuenta consume por encima de su cuota, hora a hora. Solo se cobra en cuentas con consumo ampliable.',
  mem_gb_hour_overage:
    'GB·h (1 GB de RAM durante 1 hora) que la cuenta consume por encima de su cuota, hora a hora. Solo se cobra en cuentas con consumo ampliable.',
};
const METERS: Record<UsageMeter, string> = {
  cpu_core_hour: 'CPU núcleo·h', mem_gb_hour: 'RAM GB·h',
  cpu_core_hour_overage: 'Exceso de CPU (núcleo·h sobre la cuota)', mem_gb_hour_overage: 'Exceso de RAM (GB·h sobre la cuota)',
  ai_tokens_in: 'IA tokens entrada', ai_tokens_cache_in: 'IA tokens entrada (caché)',
  ai_tokens_out: 'IA tokens salida', ai_requests: 'IA peticiones', ai_bytes: 'IA bytes', unit: 'Unidad',
};

/** El importe de un producto; cómo se cobra ya lo dice su rótulo (`cobroDe`). */
function importe(p: Product): string {
  if (p.billing_model === 'metered') return `${fmtMoney(p.price_cents, p.currency)} por ${p.unit || 'unidad'}`;
  if (p.billing_model === 'tiered') return `según el volumen${p.unit ? ` de ${p.unit}` : ''}`;
  return fmtMoney(p.price_cents, p.currency);
}

/** «Primera cuota a los 12 meses», si se aplaza. */
function aplazamiento(p: Product): string | null {
  const meses = p.billing_model === 'subscription' ? p.first_charge_months ?? 0 : 0;
  return meses > 0 ? `Primera cuota ${meses === 1 ? 'al mes' : `a los ${meses} meses`}` : null;
}

let tierSeq = 0;
/** Id local del tramo: con el índice como clave, quitar uno del medio barajaba los campos. */
const tierId = () => `t${Date.now().toString(36)}${++tierSeq}`;

interface TierDraft {
  id: string;
  upTo: string; // '' = último tramo (sin tope)
  unitUnits: string; // precio por unidad, en la moneda
}

interface Draft {
  id?: string;
  name: string;
  category: ProductCategory;
  /** Servicio al que pertenece; vacío = el producto es el servicio. */
  serviceGroup: string;
  mailboxes: string;
  extraMailbox: string;
  billingModel: BillingModel;
  priceUnits: string;
  currency: string;
  interval: 'monthly' | 'yearly';
  /** Meses hasta la primera cuota (solo cuotas; '0' = desde el primer ciclo). */
  firstChargeMonths: string;
  /** Minutos de cambios incluidos ('0' = ninguno). */
  changeMinutes: string;
  unit: string;
  unitSize: string;
  meter: UsageMeter | '';
  tierMode: 'graduated' | 'volume';
  taxRate: string;
  irpfRate: string;
  taxExempt: boolean;
  description: string;
  active: boolean;
  tiers: TierDraft[];
  /** «Al contratarlo»: qué activa y si se ofrece en el Área de clientes. */
  prov: BorradorProvision;
  portalOffer: boolean;
}

const EMPTY: Draft = {
  name: '', category: 'web', serviceGroup: '', mailboxes: '0', extraMailbox: '', billingModel: 'subscription', priceUnits: '0', currency: 'EUR', interval: 'monthly', firstChargeMonths: '0', changeMinutes: '0',
  unit: 'mes', unitSize: '1', meter: 'ai_tokens_out', tierMode: 'graduated', taxRate: '21', irpfRate: '0', taxExempt: false,
  description: '', active: true, tiers: [{ id: tierId(), upTo: '', unitUnits: '0' }],
  prov: borradorProvision(undefined), portalOffer: false,
};

function fromProduct(p: Product): Draft {
  return {
    id: p.id, name: p.name, category: p.category, serviceGroup: p.service_group ?? '', billingModel: p.billing_model,
    mailboxes: String(p.mailboxes ?? 0), extraMailbox: p.extra_mailbox_product_id ?? '',
    priceUnits: String(p.price_cents / 100), currency: p.currency,
    interval: p.interval === 'yearly' ? 'yearly' : 'monthly', firstChargeMonths: String(p.first_charge_months ?? 0), changeMinutes: String(p.change_minutes ?? 0),
    unit: p.unit, unitSize: String(p.unit_size || 1),
    meter: p.meter ?? 'ai_tokens_out', tierMode: p.tier_mode ?? 'graduated',
    taxRate: String(p.tax_rate), irpfRate: String(p.irpf_rate), taxExempt: !!p.tax_exempt,
    description: p.description ?? '', active: !!p.active,
    tiers: p.tiers.length ? p.tiers.map((t) => ({ id: tierId(), upTo: t.up_to === null ? '' : String(t.up_to), unitUnits: String(t.unit_cents / 100) })) : [{ id: tierId(), upTo: '', unitUnits: '0' }],
    prov: borradorProvision(p.provision), portalOffer: !!p.portal_offer,
  };
}

/** Buzones por unidad del borrador; solo una cuota puede incluirlos. */
const buzonesDe = (d: Draft): number => (d.billingModel === 'subscription' ? Math.min(1000, Math.max(0, Math.trunc(Number(d.mailboxes) || 0))) : 0);

/** Se puede ofrecer como buzón adicional: un buzón por unidad, con cuota anual que se paga al contratar (lo comprueba el servidor). */
const esBuzonAdicional = (p: Product): boolean =>
  !p.archived && !!p.active && p.billing_model === 'subscription' && p.interval === 'yearly' && !p.first_charge_months && p.mailboxes === 1;

export default function CatalogPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['products'], queryFn: () => api.get<{ products: Product[] }>('/products') });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [toDelete, setToDelete] = useState<Product | null>(null);
  const toDeleteShown = useLatched(toDelete);
  const isEdit = !!draft?.id;
  const [provErrores, setProvErrores] = useState<Errores>({});
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api.get<{ plans: Plan[] }>('/plans'), staleTime: 60_000 });
  // Los planes de correo salen de Mailway: se piden a la vez que los productos y, después, solo si
  // hacen falta (formulario o etiquetas de la lista).
  const usaCorreo = draft?.prov.kind === 'mail' || (q.data?.products ?? []).some((p) => provisionDe(p).kind === 'mail');
  const opciones = useQuery({ queryKey: ['launch-options'], queryFn: () => api.get<LaunchOptions>('/launch/options'), staleTime: 60_000, enabled: usaCorreo || q.isPending });
  const ctxActiva = { plans: plans.data?.plans ?? [], mailPlans: opciones.data?.mail.plans };
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['products'] });

  const save = useMutation({
    mutationFn: (provision: unknown) => {
      const d = draft!;
      const metered = d.billingModel === 'metered' || d.billingModel === 'tiered';
      const payload: Record<string, unknown> = {
        name: d.name.trim(),
        category: d.category,
        serviceGroup: d.serviceGroup.trim() || null,
        billingModel: d.billingModel,
        priceCents: Math.round(Number(d.priceUnits) * 100) || 0,
        currency: d.currency.trim().toUpperCase() || 'EUR',
        interval: d.billingModel === 'subscription' ? d.interval : d.billingModel === 'flat_one_off' ? 'one_off' : 'metered',
        unit: d.unit.trim(),
        unitSize: metered ? Number(d.unitSize) || 1 : 1,
        meter: metered ? d.meter || null : null,
        tierMode: d.billingModel === 'tiered' ? d.tierMode : null,
        taxRate: Number(d.taxRate) || 0,
        irpfRate: Number(d.irpfRate) || 0,
        taxExempt: d.taxExempt,
        description: d.description.trim() || null,
        active: d.active,
        // Un producto por uso no activa nada ni se ofrece en el Área (lo rechaza el servidor).
        provision: metered ? { kind: 'none' } : provision,
        portalOffer: metered ? false : d.portalOffer,
        // Solo una cuota fija puede aplazar su primer cobro (el servidor rechaza el resto).
        firstChargeMonths: d.billingModel === 'subscription' ? Math.min(60, Math.max(0, Math.trunc(Number(d.firstChargeMonths) || 0))) : 0,
        // Los buzones se cuentan mientras se paga una cuota.
        mailboxes: buzonesDe(d),
        extraMailboxProductId: (buzonesDe(d) > 0 && d.extraMailbox) || null,
        changeMinutes: metered ? 0 : Math.min(6000, Math.max(0, Math.trunc(Number(d.changeMinutes) || 0))),
      };
      if (d.billingModel === 'tiered') {
        payload.tiers = d.tiers
          .filter((t) => t.unitUnits !== '')
          .map((t) => ({ upTo: t.upTo.trim() ? Number(t.upTo) : null, unitCents: Math.round(Number(t.unitUnits) * 100) || 0, flatCents: 0 }));
      }
      return d.id ? api.patch(`/products/${d.id}`, payload) : api.post('/products', payload);
    },
    onSuccess: () => { toast(isEdit ? 'Producto actualizado' : 'Producto creado', 'ok'); setDraft(null); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const restore = useMutation({
    mutationFn: (id: string) => api.patch(`/products/${id}`, { archived: false }),
    onSuccess: () => { toast('Producto recuperado', 'ok'); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del<{ archived?: boolean }>(`/products/${id}`),
    onSuccess: (res) => { toast(res.archived ? 'Producto archivado (estaba en uso)' : 'Producto eliminado', 'ok'); setToDelete(null); invalidate(); },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const setProv = (patch: Partial<BorradorProvision>) => {
    setDraft((d) => (d ? { ...d, prov: { ...d.prov, ...patch } } : d));
    setProvErrores({});
  };
  const abrir = (d: Draft) => {
    setProvErrores({});
    setDraft(d);
  };
  const guardar = () => {
    if (!draft) return;
    const usoOTramos = draft.billingModel === 'metered' || draft.billingModel === 'tiered';
    const r = usoOTramos ? { provision: { kind: 'none' as const }, errores: {} } : provisionDeBorrador(draft.prov);
    setProvErrores(r.errores);
    if (!r.provision) {
      toast('Revisa el bloque «Al contratarlo»', 'err');
      return;
    }
    save.mutate(r.provision);
  };
  const setTier = (i: number, patch: Partial<TierDraft>) => setDraft((d) => (d ? { ...d, tiers: d.tiers.map((t, idx) => (idx === i ? { ...t, ...patch } : t)) } : d));

  const list = q.data?.products ?? EMPTY_LIST;
  // Por tipo, en el mismo orden que el panel de Nubimio, y dentro por servicio:
  // el pago único y las cuotas de una misma venta, en una sola tarjeta.
  const byCat = useMemo(() => agruparPorCategoria(list), [list]);
  const servicios = useMemo(() => [...new Set(list.map((p) => p.service_group).filter((s): s is string => !!s))].sort((a, b) => a.localeCompare(b, 'es')), [list]);
  const metered = draft && (draft.billingModel === 'metered' || draft.billingModel === 'tiered');

  return (
    <div className="mx-auto max-w-[62.5rem] px-4 py-7 sm:px-6 sm:py-10">
      <Link to="/workspaces" className="mb-4 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-txt max-sm:-mt-2 max-sm:mb-2 max-sm:py-2">
        <ArrowLeft size={13} /> Cuentas y clientes
      </Link>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Catálogo</h1>
          <p className="mt-1.5 text-sm text-sub">Servicios que se facturan, por tipo, con su pago único y sus cuotas. Se contratan en cada cuenta.</p>
        </div>
        <Button onClick={() => abrir({ ...EMPTY })}>
          <Plus size={15} /> Nuevo producto
        </Button>
      </div>

      {q.isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : q.isError ? (
        <div className="card">
          <ErrorState
            title="No se ha podido cargar el catálogo"
            error={q.error}
            onRetry={() => q.refetch()}
            retrying={q.isFetching}
          />
        </div>
      ) : byCat.length === 0 ? (
        <div className="card">
          <EmptyState
            title="Todavía no hay productos"
            description="Crea el primero para poder facturar servicios a tus clientes."
            action={<Button onClick={() => abrir({ ...EMPTY })}><Plus size={15} /> Nuevo producto</Button>}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {byCat.map((g) => (
            <section key={g.cat}>
              <h2 className="mb-2.5 eyebrow text-subtle">{g.label}</h2>
              <div className="card divide-y divide-line">
                {g.servicios.map((servicio) => (
                  <div key={servicio.nombre} className="grid gap-x-6 gap-y-2 px-4 py-3.5 sm:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
                    <h3 className="text-sm font-semibold sm:pt-1">{servicio.nombre}</h3>
                    <ul className="flex flex-col gap-2.5">
                      {servicio.items.map((p) => (
                        <PrecioDeServicio
                          key={p.id}
                          p={p}
                          servicio={servicio.nombre}
                          activa={textoActiva(provisionDe(p), 1, { ...ctxActiva, currency: p.currency })}
                          recuperando={restore.isPending}
                          onEditar={() => abrir(fromProduct(p))}
                          onRecuperar={() => restore.mutate(p.id)}
                          onEliminar={() => setToDelete(p)}
                        />
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      <Modal open={!!draft} onClose={() => setDraft(null)} title={isEdit ? `Editar ${draft?.name || 'producto'}` : 'Nuevo producto'} wide>
        {draft && (
          <div className="flex flex-col gap-3.5">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="col-span-2"><Field label="Nombre"><input className="input" value={draft.name} onChange={(e) => set({ name: e.target.value })} autoFocus placeholder="Ej.: Hosting Pro, IA GPT-4o" /></Field></div>
              <Field label="Categoría">
                <select className="input" value={draft.category} onChange={(e) => set({ category: e.target.value as ProductCategory })}>
                  {CATEGORIA_ORDEN.map((c) => <option key={c} value={c}>{CATEGORIA_LABEL[c]}</option>)}
                </select>
              </Field>
              <Field label="Forma de cobro">
                <select className="input" value={draft.billingModel} onChange={(e) => set({ billingModel: e.target.value as BillingModel })}>
                  {(Object.keys(MODELS) as BillingModel[]).map((m) => <option key={m} value={m}>{MODELS[m]}</option>)}
                </select>
              </Field>
            </div>

            <Field label="Servicio" hint="Nombre común del pago único y las cuotas de una misma venta. Vacío: el producto es un servicio por sí mismo">
              <input className="input" maxLength={80} list="servicios-del-catalogo" value={draft.serviceGroup} onChange={(e) => set({ serviceGroup: e.target.value })} placeholder="Ej.: Solo correo Negocio" />
              <datalist id="servicios-del-catalogo">{servicios.map((n) => <option key={n} value={n} />)}</datalist>
            </Field>

            <p className="rounded-md border border-line bg-bg px-3 py-2 text-xs text-sub">{MODEL_HELP[draft.billingModel]}</p>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {draft.billingModel !== 'tiered' && (
                <Field label={draft.billingModel === 'metered' ? 'Precio / unidad' : 'Precio'}><input className="input tnum" type="number" inputMode="decimal" min={0} step="0.01" value={draft.priceUnits} onChange={(e) => set({ priceUnits: e.target.value })} /></Field>
              )}
              <Field label="Moneda"><input className="input" maxLength={3} value={draft.currency} onChange={(e) => set({ currency: e.target.value })} /></Field>
              <Field label="Unidad" hint="Por ejemplo: mes, 1k tokens, hora"><input className="input" value={draft.unit} onChange={(e) => set({ unit: e.target.value })} /></Field>
              {draft.billingModel === 'subscription' && (
                <Field label="Periodo">
                  <select className="input" value={draft.interval} onChange={(e) => set({ interval: e.target.value as 'monthly' | 'yearly' })}>
                    <option value="monthly">Mensual</option>
                    <option value="yearly">Anual</option>
                  </select>
                </Field>
              )}
              {draft.billingModel === 'subscription' && (
                <Field label="Primera cuota" hint="Meses desde la contratación. 0: la anual se paga al aceptar el presupuesto; la mensual, desde el primer ciclo">
                  <input className="input tnum" type="number" inputMode="numeric" min={0} max={60} step={1} value={draft.firstChargeMonths} onChange={(e) => set({ firstChargeMonths: e.target.value })} />
                </Field>
              )}
              {!metered && (
                <Field
                  label="Minutos de cambios"
                  hint={draft.billingModel === 'subscription' ? 'Incluidos cada mes en la cuota. 0: ninguno' : 'Con 60, este producto fija el precio de la hora de cambios. 0: ninguno'}
                >
                  <input className="input tnum" type="number" inputMode="numeric" min={0} max={6000} step={1} value={draft.changeMinutes} onChange={(e) => set({ changeMinutes: e.target.value })} />
                </Field>
              )}
            </div>

            {draft.billingModel === 'subscription' && (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <Field label="Buzones por unidad" hint="El cliente puede crearlos mientras paga la cuota">
                  <input className="input tnum" type="number" inputMode="numeric" min={0} max={1000} step={1} value={draft.mailboxes} onChange={(e) => set({ mailboxes: e.target.value })} />
                </Field>
                {buzonesDe(draft) > 0 && (
                  <div className="col-span-2 sm:col-span-3">
                    <Field label="Buzón adicional" hint="Se ofrece en el Área de clientes al completar los buzones contratados. Solo cuotas anuales de un buzón">
                      <select className="input" value={draft.extraMailbox} onChange={(e) => set({ extraMailbox: e.target.value })}>
                        <option value="">No se ofrece</option>
                        {list.filter(esBuzonAdicional).map((p) => <option key={p.id} value={p.id}>{p.name} · {importe(p)}</option>)}
                      </select>
                    </Field>
                  </div>
                )}
              </div>
            )}

            {metered && draft.meter && METER_HELP[draft.meter] && (
              <p className="rounded-lg border border-line bg-bg px-3 py-2 text-xs text-sub">{METER_HELP[draft.meter]}</p>
            )}
            {metered && (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <Field label="Medidor">
                  <select className="input" value={draft.meter} onChange={(e) => set({ meter: e.target.value as UsageMeter })}>
                    {(Object.keys(METERS) as UsageMeter[]).map((m) => <option key={m} value={m}>{METERS[m]}</option>)}
                  </select>
                </Field>
                <Field label="Precio por cada" hint="Unidades del medidor · 1000000 = por 1M de tokens">
                  <input className="input tnum" type="number" inputMode="numeric" min={1} step={1} value={draft.unitSize} onChange={(e) => set({ unitSize: e.target.value })} />
                </Field>
                {draft.billingModel === 'tiered' && (
                  <Field label="Modo de tramos">
                    <select className="input" value={draft.tierMode} onChange={(e) => set({ tierMode: e.target.value as 'graduated' | 'volume' })}>
                      <option value="graduated">Progresivo</option>
                      <option value="volume">Por volumen</option>
                    </select>
                  </Field>
                )}
              </div>
            )}

            {draft.billingModel === 'tiered' && (
              <Field label="Tramos de precio" hint="Si «hasta» se deja vacío, es el último tramo (sin límite)">
                <div className="flex flex-col gap-1.5">
                  <div className="grid grid-cols-[1fr_1fr_2.25rem] items-center gap-2 px-1 text-xs text-subtle">
                    <span>Hasta (unidades)</span><span>Precio / unidad</span><span />
                  </div>
                  {draft.tiers.map((t, i) => (
                    <div key={t.id} className="grid grid-cols-[1fr_1fr_2.25rem] items-center gap-2">
                      <input className="input tnum" type="number" inputMode="numeric" min={1} placeholder="∞" value={t.upTo} onChange={(e) => setTier(i, { upTo: e.target.value })} />
                      <input className="input tnum" type="number" inputMode="decimal" min={0} step="0.001" value={t.unitUnits} onChange={(e) => setTier(i, { unitUnits: e.target.value })} />
                      <button type="button" onClick={() => set({ tiers: draft.tiers.filter((_, idx) => idx !== i) })} className="justify-self-center rounded-md p-1.5 text-subtle hover:bg-err/[.12] hover:text-err disabled:opacity-30 max-sm:p-2.5" disabled={draft.tiers.length <= 1} title="Eliminar tramo" aria-label="Eliminar tramo"><Trash2 size={13} /></button>
                    </div>
                  ))}
                  <button type="button" onClick={() => set({ tiers: [...draft.tiers, { id: tierId(), upTo: '', unitUnits: '0' }] })} className="mt-1 inline-flex w-fit items-center gap-1 text-xs text-acc-soft hover:underline"><Plus size={12} /> Añadir tramo</button>
                </div>
              </Field>
            )}

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Field label="IVA (%)"><input className="input tnum" type="number" inputMode="decimal" min={0} max={100} value={draft.taxRate} onChange={(e) => set({ taxRate: e.target.value })} disabled={draft.taxExempt} /></Field>
              <Field label="IRPF (%)"><input className="input tnum" type="number" inputMode="decimal" min={0} max={100} value={draft.irpfRate} onChange={(e) => set({ irpfRate: e.target.value })} /></Field>
              <label className="mt-6 flex cursor-pointer items-center gap-2 text-sm text-sub">
                <input type="checkbox" checked={draft.taxExempt} onChange={(e) => set({ taxExempt: e.target.checked })} className="h-4 w-4 shrink-0 accent-acc" /> Exento de IVA
              </label>
              <label className="mt-6 flex cursor-pointer items-center gap-2 text-sm text-sub">
                <input type="checkbox" checked={draft.active} onChange={(e) => set({ active: e.target.checked })} className="h-4 w-4 shrink-0 accent-acc" /> Activo
              </label>
            </div>

            <Field label="Descripción"><textarea className="input min-h-14" value={draft.description} onChange={(e) => set({ description: e.target.value })} placeholder="Descripción del contenido, visible para el cliente" /></Field>

            <AlContratarlo
              draft={draft}
              errores={provErrores}
              plans={plans.data?.plans}
              opciones={opciones.data}
              opcionesCargando={opciones.isLoading && usaCorreo}
              opcionesError={opciones.isError}
              onProv={setProv}
              onPortal={(v) => set({ portalOffer: v })}
            />

            <div className="mt-1.5 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setDraft(null)}>Cancelar</Button>
              <Button onClick={guardar} loading={save.isPending} disabled={!draft.name.trim()}>{isEdit ? 'Guardar' : 'Crear producto'}</Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => toDelete && remove.mutate(toDelete.id)}
        title={toDeleteShown?.in_use ? 'Archivar producto' : 'Eliminar producto'}
        message={toDeleteShown?.in_use
          ? `«${toDeleteShown.name}» está contratado por alguna cuenta: se archivará (se conserva el histórico) en lugar de eliminarse.`
          : `El producto «${toDeleteShown?.name ?? ''}» se eliminará del catálogo.`}
        loading={remove.isPending}
      />
    </div>
  );
}

// ---------- un precio dentro de la tarjeta de su servicio ----------

function PrecioDeServicio({
  p,
  servicio,
  activa,
  recuperando,
  onEditar,
  onRecuperar,
  onEliminar,
}: {
  p: Product;
  servicio: string;
  activa: string | null;
  recuperando: boolean;
  onEditar: () => void;
  onRecuperar: () => void;
  onEliminar: () => void;
}) {
  const detalles = [
    p.name !== servicio && p.name,
    p.meter && METERS[p.meter],
    p.tax_exempt ? 'Exento de IVA' : `IVA ${p.tax_rate} %`,
    aplazamiento(p),
    !!p.mailboxes && (p.mailboxes === 1 ? '1 buzón' : `${fmtNum(p.mailboxes)} buzones`),
    p.in_use && !p.archived && 'Contratado',
    !p.active && !p.archived && 'Inactivo',
    !!p.archived && 'Archivado',
  ].filter(Boolean);
  return (
    <li className={cx('flex items-start justify-between gap-3', !!p.archived && 'opacity-60')}>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-x-3 text-sm">
          <span className="text-sub sm:w-44">{cobroDe(p)}</span>
          <span className="font-medium text-txt tnum">{importe(p)}</span>
        </p>
        <p className="mt-0.5 text-xs text-subtle">{detalles.join(' · ')}</p>
        {(activa || !!p.portal_offer) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {activa && (
              <Chip size="sm" icon={<Zap size={10} />} className="max-w-full" title={activa}>
                <span className="min-w-0 truncate">{activa}</span>
              </Chip>
            )}
            {!!p.portal_offer && (
              <Chip size="sm" icon={<Store size={10} />}>
                En el Área de clientes
              </Chip>
            )}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button onClick={onEditar} className="rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5" title="Editar" aria-label={`Editar ${p.name}`}><Pencil size={14} /></button>
        {p.archived ? (
          <button onClick={onRecuperar} disabled={recuperando} className="rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5" title="Recuperar: vuelve a estar a la venta" aria-label={`Recuperar ${p.name}`}><ArchiveRestore size={14} /></button>
        ) : (
          <button onClick={onEliminar} className="rounded-md p-1.5 text-subtle hover:bg-err/[.12] hover:text-err max-sm:p-2.5" title={p.in_use ? 'En uso: se archivará en lugar de eliminarse' : 'Eliminar'} aria-label={`${p.in_use ? 'Archivar' : 'Eliminar'} ${p.name}`}><Trash2 size={14} /></button>
        )}
      </div>
    </li>
  );
}

// ---------- «Al contratarlo» ----------

const KINDS: ProvisionKind[] = ['none', 'hosting_plan', 'resources', 'mail', 'ai', 'web', 'tienda', 'domain', 'mailboxes'];

function AlContratarlo({
  draft,
  errores,
  plans,
  opciones,
  opcionesCargando,
  opcionesError,
  onProv,
  onPortal,
}: {
  draft: Draft;
  errores: Errores;
  plans: Plan[] | undefined;
  opciones: LaunchOptions | undefined;
  opcionesCargando: boolean;
  opcionesError: boolean;
  onProv: (patch: Partial<BorradorProvision>) => void;
  onPortal: (v: boolean) => void;
}) {
  const usoOTramos = draft.billingModel === 'metered' || draft.billingModel === 'tiered';
  const b = draft.prov;
  const err = (k: string) => errores[k] ?? null;
  const vivos = (plans ?? []).filter((p) => !p.archived || p.id === b.planId);
  const recurso = (k: keyof BorradorProvision, label: string, hint?: string) => (
    <Field label={label} error={err(k)} hint={hint}>
      <input className="input tnum" inputMode="decimal" value={b[k]} aria-invalid={!!err(k)} onChange={(e) => onProv({ [k]: e.target.value })} placeholder="0" />
    </Field>
  );
  return (
    <fieldset className="rounded-xl border border-line p-3.5">
      <legend className="px-1 text-sm font-semibold text-txt">Al contratarlo</legend>
      {usoOTramos ? (
        <p className="text-xs leading-5 text-subtle">
          Un producto por uso o por tramos no tiene un precio fijo que presupuestar: no activa servicios ni se ofrece en el Área de clientes.
        </p>
      ) : (
        <p className="mb-3 text-xs leading-5 text-subtle">Activación automática en la cuenta del cliente al aceptar un presupuesto con este producto.</p>
      )}
      <div className="flex flex-col gap-3">
        <Field label="Activación en la cuenta">
          <select className="input" value={usoOTramos ? 'none' : b.kind} disabled={usoOTramos} onChange={(e) => onProv({ kind: e.target.value as ProvisionKind })}>
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {PROVISION_KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </Field>

        {!usoOTramos && b.kind === 'hosting_plan' && (
          <Field label="Plan de hosting" error={err('planId')} hint={plans && vivos.length === 0 ? 'No hay planes: créalos en Planes.' : 'Sustituye el plan que tenga la cuenta.'}>
            <select className="input" value={b.planId} aria-invalid={!!err('planId')} onChange={(e) => onProv({ planId: e.target.value })}>
              <option value="">{plans ? 'Elige un plan' : 'Cargando planes…'}</option>
              {vivos.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.archived ? ' (archivado)' : ''}
                </option>
              ))}
            </select>
          </Field>
        )}

        {!usoOTramos && b.kind === 'resources' && (
          <div>
            <p className="mb-2 text-xs text-sub">Se suma a la cuota de la cuenta, multiplicado por la cantidad contratada. Deja en blanco los recursos que no amplía.</p>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {recurso('cpuCores', 'CPU (núcleos)')}
              {recurso('memoryGb', 'Memoria (GB)')}
              {recurso('diskGb', 'Disco (GB)')}
              {recurso('projects', 'Proyectos')}
              {recurso('services', 'Servicios')}
              {recurso('members', 'Usuarios')}
            </div>
            {err('resources') && <p className="mt-2 text-xs text-err">{err('resources')}</p>}
          </div>
        )}

        {!usoOTramos && b.kind === 'mail' && (
          <Field
            label="Plan de correo"
            hint={
              opcionesError
                ? 'No se han podido consultar los planes de Mailway.'
                : opciones && !opciones.mail.configured
                  ? 'Mailway no está conectado: se usará su plan por defecto cuando se conecte.'
                  : opciones?.mail.error
                    ? `Mailway no responde: ${opciones.mail.error}`
                    : 'Si la cuenta ya tiene correo, se le cambia a este plan.'
            }
          >
            <select className="input" value={b.mailPlanId} onChange={(e) => onProv({ mailPlanId: e.target.value })}>
              <option value="">{opcionesCargando ? 'Cargando planes…' : 'Plan por defecto de Mailway'}</option>
              {(opciones?.mail.plans ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.maxMailboxes} buzones
                </option>
              ))}
              {b.mailPlanId && !(opciones?.mail.plans ?? []).some((p) => p.id === b.mailPlanId) && <option value={b.mailPlanId}>{b.mailPlanId}</option>}
            </select>
          </Field>
        )}

        {!usoOTramos && b.kind === 'ai' && (
          <div className="sm:w-1/2">
            <Field label="Tope mensual (€)" error={err('aiBudget')} hint="Se suma al tope de la cuenta por cada unidad. En blanco, solo activa la IA.">
              <input className="input tnum" inputMode="decimal" value={b.aiBudget} aria-invalid={!!err('aiBudget')} onChange={(e) => onProv({ aiBudget: e.target.value })} placeholder="20,00" />
            </Field>
          </div>
        )}

        {!usoOTramos && b.kind === 'web' && (
          <p className="text-xs leading-5 text-sub">
            Al cobrarse, publica la maqueta del presupuesto en la cuenta del cliente, le solicita el dominio y crea el buzón.
          </p>
        )}

        {!usoOTramos && b.kind === 'tienda' && (
          <p className="text-xs leading-5 text-sub">
            Al cobrarse, solicita al cliente el dominio, monta la tienda en su cuenta, crea sus buzones y le envía el acceso. Incluye un dominio .es.
          </p>
        )}

        {!usoOTramos && b.kind === 'domain' && (
          <div className="space-y-3">
            <div className="sm:w-1/2">
              <Field label="Terminación" hint="Con .es o .com, después del pago solo se le proponen nombres con esa terminación.">
                <select className="input" value={b.extension} onChange={(e) => onProv({ extension: e.target.value as BorradorProvision['extension'] })}>
                  <option value="">.es o .com, la que elija el cliente</option>
                  <option value="es">Solo .es</option>
                  <option value="com">Solo .com</option>
                </select>
              </Field>
            </div>
            <p className="text-xs leading-5 text-sub">Registra el dominio que elija el cliente, a su nombre. Va junto a «Web con dominio y buzón» o «Tienda online con dominio y buzones», o como sobrecoste de un dominio más caro.</p>
          </div>
        )}

        {!usoOTramos && b.kind === 'mailboxes' && (
          <p className="text-xs leading-5 text-sub">
            Al cobrarse, solicita al cliente su dominio y sus direcciones, crea los buzones contratados y le envía los registros DNS. El correo no se cambia hasta que los buzones existen.
          </p>
        )}

        <div className="flex items-start justify-between gap-3 border-t border-line pt-3">
          <div className="min-w-0">
            <p className="text-sm text-txt">Ofrecer en el Área de clientes</p>
            <p className="mt-0.5 text-xs leading-5 text-subtle">
              {usoOTramos ? 'No disponible para productos por uso o por tramos.' : 'El cliente puede solicitarlo desde su área para ampliar servicios.'}
            </p>
          </div>
          <Toggle checked={!usoOTramos && draft.portalOffer} onChange={onPortal} disabled={usoOTramos} label="Ofrecer en el Área de clientes" />
        </div>
      </div>
    </fieldset>
  );
}
