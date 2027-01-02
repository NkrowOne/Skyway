import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowDown, ArrowLeft, ArrowUp, History, Lock, Plus, Trash2, Zap } from 'lucide-react';
import { api, ApiError } from '../api';
import { COUNTRY_OPTIONS, DEFAULT_COUNTRY } from '../countries';
import { Button, EditorBar, ErrorState, Field, PageHeader, Segmented, Skeleton, useToast } from '../components/ui';
import { OpcionesDeCatalogo } from '../components/OpcionesDeCatalogo';
import { TotalesPresupuesto } from '../components/negocio/TotalesPresupuesto';
import {
  INICIO_SERVICIOS,
  PERIOD_LABEL,
  QuoteAdmin,
  QuoteDetailResponse,
  QuoteInput,
  QuoteLine,
  QuotePeriod,
  QuotePreviewResponse,
  QuoteSettings,
  RecurringStart,
  DIA_MS,
  TIPOS_CONDICIONES,
  decimalTexto,
  desdeFechaInput,
  dinero,
  eurosTexto,
  fechaHora,
  fechaInput,
  idLinea,
  inicioServicios,
  parseDecimal,
  parseEuros,
  conAltaDeWebEnDosPagos,
  condicionesDeWeb,
} from '../negocio';
import { BillingProfileResponse, Plan, Product, Workspace } from '../types';
import { LaunchOptions, Provision, textoActiva } from '../lanzamiento';
import { cx } from '../utils';

/*
 * Editor de presupuestos (crear y editar).
 *
 * Todo lo que se escribe vive como texto mientras se edita (importes con coma,
 * cantidades a medio escribir) y solo se convierte al guardar. Los totales los
 * calcula siempre el servidor (`/quotes/preview`): el navegador nunca suma
 * importes, para que lo que se ve aquí sea exactamente lo que verá el cliente.
 *
 * Lo escrito se copia en localStorage mientras haya cambios sin guardar: si la
 * red falla al guardar o se cierra la pestaña, al volver se ofrece recuperarlo.
 */

interface LineaEd {
  id: string;
  label: string;
  description: string;
  qty: string;
  precio: string;
  taxRate: string;
  period: QuotePeriod;
  productId: string | null;
}

interface Borrador {
  modoCliente: 'cuenta' | 'nuevo';
  workspaceId: string;
  requestId: string | null;
  customerName: string;
  contactName: string;
  email: string;
  phone: string;
  taxId: string;
  address: string;
  country: string;
  title: string;
  intro: string;
  terms: string;
  notesInternal: string;
  lines: LineaEd[];
  discountPct: string;
  depositPct: string;
  recurringStart: RecurringStart;
  planId: string;
  validUntil: string;
  currency: string;
}

type Errores = Record<string, string>;

const LOCKED: QuoteAdmin['status'][] = ['accepted', 'cancelled'];

function lineaVacia(iva: number): LineaEd {
  return { id: idLinea(), label: '', description: '', qty: '1', precio: '', taxRate: decimalTexto(iva), period: 'once', productId: null };
}

function desdeQuote(q: QuoteAdmin): Borrador {
  return {
    modoCliente: q.workspaceId ? 'cuenta' : 'nuevo',
    workspaceId: q.workspaceId ?? '',
    requestId: q.requestId,
    customerName: q.customerName,
    contactName: q.contactName,
    email: q.email,
    phone: q.phone,
    taxId: q.taxId,
    address: q.address,
    country: q.country || DEFAULT_COUNTRY,
    title: q.title,
    intro: q.intro,
    terms: q.terms,
    notesInternal: q.notesInternal,
    lines: q.lines.map((l) => ({
      id: l.id,
      label: l.label,
      description: l.description ?? '',
      qty: decimalTexto(l.qty),
      precio: eurosTexto(l.unitCents),
      taxRate: decimalTexto(l.taxRate),
      period: l.period,
      productId: l.productId ?? null,
    })),
    discountPct: decimalTexto(q.discountPct),
    depositPct: decimalTexto(q.depositPct),
    recurringStart: q.recurringStart,
    planId: q.planId ?? '',
    validUntil: fechaInput(q.validUntil),
    currency: q.currency,
  };
}

function nuevoBorrador(settings: QuoteSettings | undefined, iva: number, currency: string): Borrador {
  return {
    modoCliente: 'nuevo',
    workspaceId: '',
    requestId: null,
    customerName: '',
    contactName: '',
    email: '',
    phone: '',
    taxId: '',
    address: '',
    country: DEFAULT_COUNTRY,
    title: '',
    intro: settings?.defaultIntro ?? '',
    terms: settings?.defaultTerms ?? '',
    notesInternal: '',
    lines: [lineaVacia(iva)],
    discountPct: '0',
    depositPct: '100',
    recurringStart: settings?.defaultStart ?? 'on_payment',
    planId: '',
    validUntil: fechaInput(Date.now() + (settings?.validDays ?? 30) * DIA_MS),
    currency,
  };
}

function rellenarDesdeCuenta(b: Borrador, ws: Workspace): Borrador {
  return {
    ...b,
    workspaceId: ws.id,
    customerName: ws.name,
    email: ws.billing_email ?? '',
    taxId: ws.billing_tax_id ?? '',
    address: ws.billing_address ?? '',
    country: ws.billing_country ?? DEFAULT_COUNTRY,
    contactName: ws.contact_name ?? b.contactName,
    phone: ws.contact_phone ?? b.phone,
  };
}

/** Líneas convertidas a números; las que no se pueden leer quedan fuera y se informan. */
function lineasValidas(lines: LineaEd[]): { lines: QuoteLine[]; errores: Errores } {
  const out: QuoteLine[] = [];
  const errores: Errores = {};
  lines.forEach((l, i) => {
    const qty = parseDecimal(l.qty);
    const unit = parseEuros(l.precio);
    const tax = parseDecimal(l.taxRate);
    let ok = true;
    if (!l.label.trim()) {
      errores[`lines.${i}.label`] = 'Escribe el concepto';
      ok = false;
    }
    if (qty == null || qty <= 0) {
      errores[`lines.${i}.qty`] = 'Mayor que 0';
      ok = false;
    }
    if (unit == null) {
      errores[`lines.${i}.unitCents`] = 'Importe no válido';
      ok = false;
    }
    if (tax == null || tax > 100) {
      errores[`lines.${i}.taxRate`] = 'Entre 0 y 100';
      ok = false;
    }
    if (ok)
      out.push({
        id: l.id,
        label: l.label.trim(),
        description: l.description.trim() || undefined,
        qty: Math.round(qty! * 1000) / 1000,
        unitCents: unit!,
        taxRate: tax!,
        period: l.period,
        productId: l.productId,
      });
  });
  return { lines: out, errores };
}

function aInput(b: Borrador): { input: QuoteInput | null; errores: Errores } {
  const errores: Errores = {};
  if (!b.customerName.trim()) errores.customerName = 'Indica el cliente';
  if (!b.title.trim()) errores.title = 'Indica un título';
  if (b.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email.trim())) errores.email = 'Correo electrónico no válido';
  if (b.modoCliente === 'cuenta' && !b.workspaceId) errores.workspaceId = 'Elige la cuenta';
  const disc = parseDecimal(b.discountPct || '0');
  const dep = parseDecimal(b.depositPct || '100');
  if (disc == null || disc > 100) errores.discountPct = 'Entre 0 y 100';
  if (dep == null || dep > 100) errores.depositPct = 'Entre 0 y 100';
  const lv = lineasValidas(b.lines);
  Object.assign(errores, lv.errores);
  if (b.lines.length === 0) errores.lines = 'Añade al menos una línea';
  const validUntil = b.validUntil ? desdeFechaInput(b.validUntil) : null;
  if (Object.keys(errores).length > 0) return { input: null, errores };
  return {
    errores,
    input: {
      workspaceId: b.modoCliente === 'cuenta' ? b.workspaceId : null,
      requestId: b.requestId,
      customerName: b.customerName.trim(),
      contactName: b.contactName.trim(),
      email: b.email.trim(),
      phone: b.phone.trim(),
      taxId: b.taxId.trim(),
      address: b.address.trim(),
      country: b.country,
      title: b.title.trim(),
      intro: b.intro,
      terms: b.terms,
      notesInternal: b.notesInternal,
      lines: lv.lines,
      discountPct: disc!,
      depositPct: dep!,
      recurringStart: b.recurringStart,
      planId: b.planId || null,
      validUntil,
      currency: b.currency,
    },
  };
}

const claveCopia = (id: string | undefined) => `skyway:presupuesto:${id ?? 'nuevo'}`;

interface Copia {
  b: Borrador;
  ts: number;
}

function leerCopia(id: string | undefined): Copia | null {
  try {
    const raw = localStorage.getItem(claveCopia(id));
    if (!raw) return null;
    const c = JSON.parse(raw) as Copia;
    return c && c.b && Array.isArray(c.b.lines) ? c : null;
  } catch {
    return null;
  }
}

function borrarCopia(id: string | undefined) {
  try {
    localStorage.removeItem(claveCopia(id));
  } catch {
    /* sin almacenamiento local: no hay copia que borrar */
  }
}

/** Productos del catálogo que caben en un presupuesto: precio fijo, único o periódico. */
function productosPresupuestables(products: Product[]): Product[] {
  return products.filter(
    (p) => !p.archived && p.active && (p.billing_model === 'flat_one_off' || p.billing_model === 'subscription') && p.interval !== 'metered',
  );
}

function periodoDeProducto(p: Product): QuotePeriod {
  return p.interval === 'monthly' ? 'monthly' : p.interval === 'yearly' ? 'yearly' : 'once';
}

export default function PresupuestoEditorPage() {
  const { id } = useParams<{ id: string }>();
  const [params] = useSearchParams();
  const esNuevo = !id;

  const detalle = useQuery({
    queryKey: ['quote', id],
    queryFn: () => api.get<QuoteDetailResponse>(`/quotes/${id}`),
    enabled: !esNuevo,
  });
  const settings = useQuery({ queryKey: ['quote-settings'], queryFn: () => api.get<QuoteSettings>('/quotes/settings'), staleTime: 60_000 });
  const perfil = useQuery({ queryKey: ['billing-profile'], queryFn: () => api.get<BillingProfileResponse>('/billing/profile'), staleTime: 60_000 });

  const listo = esNuevo ? !settings.isLoading && !perfil.isLoading : !!detalle.data;
  const error = esNuevo ? null : detalle.error;

  if (error) {
    return (
      <div className="mx-auto max-w-[70rem] px-4 py-7 sm:px-8 sm:py-8">
        <Link to="/quotes" className="mb-4 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-txt">
          <ArrowLeft size={13} /> Presupuestos
        </Link>
        <div className="card">
          <ErrorState title="No se ha podido cargar el presupuesto" error={error} onRetry={() => detalle.refetch()} retrying={detalle.isFetching} />
        </div>
      </div>
    );
  }
  if (!listo) {
    return (
      <div className="mx-auto max-w-[70rem] px-4 py-7 sm:px-8 sm:py-8" aria-busy>
        <Skeleton className="h-8 w-64" />
        <div className="mt-6 grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <Skeleton className="h-96 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      </div>
    );
  }

  const quote = detalle.data?.quote ?? null;
  if (quote && LOCKED.includes(quote.status)) {
    return (
      <div className="mx-auto max-w-[45rem] px-4 py-10">
        <div className="card flex flex-col items-center gap-3 px-6 py-12 text-center">
          <Lock size={22} className="text-subtle" aria-hidden />
          <p className="text-base font-semibold">
            {quote.status === 'accepted' ? 'Un presupuesto aceptado no se puede modificar' : 'Un presupuesto cancelado no se puede modificar'}
          </p>
          <p className="max-w-sm text-xs leading-5 text-subtle">Si necesitas otra versión, duplícalo desde su ficha y edita la copia.</p>
          <Link to={`/quotes/${quote.id}`} className="mt-2 inline-flex h-9 items-center rounded-lg border border-line bg-surface2 px-3.5 text-sm font-medium hover:border-line2">
            Ir a la ficha
          </Link>
        </div>
      </div>
    );
  }

  const iva = perfil.data?.profile.vatRate ?? 21;
  const inicial = quote ? desdeQuote(quote) : nuevoBorrador(settings.data, iva, perfil.data?.profile.currency || 'EUR');
  return (
    <Editor
      key={id ?? 'nuevo'}
      id={id}
      quote={quote}
      inicial={inicial}
      settings={settings.data}
      iva={iva}
      workspaceParam={esNuevo ? params.get('workspace') : null}
    />
  );
}

function Editor({
  id,
  quote,
  inicial,
  settings,
  iva,
  workspaceParam,
}: {
  id: string | undefined;
  quote: QuoteAdmin | null;
  inicial: Borrador;
  settings: QuoteSettings | undefined;
  iva: number;
  workspaceParam: string | null;
}) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [base] = useState(inicial);
  const [b, setB] = useState<Borrador>(inicial);
  const [errores, setErrores] = useState<Errores>({});
  const [copia, setCopia] = useState<Copia | null>(() => {
    const c = leerCopia(id);
    return c && JSON.stringify(c.b) !== JSON.stringify(inicial) ? c : null;
  });

  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: () => api.get<{ workspaces: Workspace[] }>('/workspaces'), staleTime: 30_000 });
  const products = useQuery({ queryKey: ['products'], queryFn: () => api.get<{ products: Product[] }>('/products'), staleTime: 60_000 });
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api.get<{ plans: Plan[] }>('/plans'), staleTime: 60_000 });

  const cuentas = useMemo(
    () => [...(workspaces.data?.workspaces ?? [])].sort((x, y) => x.name.localeCompare(y.name, 'es')),
    [workspaces.data],
  );
  const catalogo = useMemo(() => productosPresupuestables(products.data?.products ?? []), [products.data]);

  // «Activa: …» bajo las líneas que vienen de un producto que activa algo. Manda
  // el producto del catálogo (el servidor lo vuelve a leer al guardar); si ya no
  // está, la instantánea guardada en la línea.
  const provisionDeLinea = (l: LineaEd): Provision | null => {
    if (!l.productId) return null;
    const p = products.data?.products.find((x) => x.id === l.productId)?.provision ?? quote?.lines.find((x) => x.id === l.id)?.provision;
    return p && p.kind !== 'none' ? p : null;
  };
  const hayCorreo = b.lines.some((l) => provisionDeLinea(l)?.kind === 'mail');
  const opcionesLanzar = useQuery({ queryKey: ['launch-options'], queryFn: () => api.get<LaunchOptions>('/launch/options'), staleTime: 60_000, enabled: hayCorreo });
  const ctxActiva = { plans: plans.data?.plans ?? [], mailPlans: opcionesLanzar.data?.mail.plans, currency: b.currency };

  // «Nuevo presupuesto» desde la ficha de una cuenta: llega con la cuenta elegida.
  const aplicadoParam = useRef(false);
  useEffect(() => {
    if (aplicadoParam.current || !workspaceParam || !workspaces.data) return;
    aplicadoParam.current = true;
    const ws = workspaces.data.workspaces.find((w) => w.id === workspaceParam);
    if (ws) setB((prev) => rellenarDesdeCuenta({ ...prev, modoCliente: 'cuenta' }, ws));
  }, [workspaceParam, workspaces.data]);

  const dirty = JSON.stringify(b) !== JSON.stringify(base);

  // Copia local mientras haya cambios sin guardar.
  useEffect(() => {
    if (!dirty || copia) return;
    const t = window.setTimeout(() => {
      try {
        localStorage.setItem(claveCopia(id), JSON.stringify({ b, ts: Date.now() } satisfies Copia));
      } catch {
        /* almacenamiento lleno o desactivado: se sigue sin copia */
      }
    }, 400);
    return () => window.clearTimeout(t);
  }, [b, dirty, id, copia]);

  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [dirty]);

  const set = useCallback((patch: Partial<Borrador>) => setB((prev) => ({ ...prev, ...patch })), []);
  const setLinea = (i: number, patch: Partial<LineaEd>) =>
    setB((prev) => ({ ...prev, lines: prev.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));
  const moverLinea = (i: number, d: -1 | 1) =>
    setB((prev) => {
      const j = i + d;
      if (j < 0 || j >= prev.lines.length) return prev;
      const lines = [...prev.lines];
      [lines[i], lines[j]] = [lines[j], lines[i]];
      return { ...prev, lines };
    });
  /** Cambia las líneas y, si entra o sale el alta de una web en dos pagos, sus condiciones. */
  const conLineas = (prev: Borrador, lines: LineaEd[]): Borrador => {
    const hay = (ls: LineaEd[]) => conAltaDeWebEnDosPagos(ls.map((l) => ({ label: l.label, period: l.period, precio: parseEuros(l.precio) })));
    return condicionesDeWeb({ ...prev, lines }, hay(prev.lines), hay(lines), settings?.defaultStart ?? 'on_payment');
  };
  const quitarLinea = (i: number) => setB((prev) => conLineas(prev, prev.lines.filter((_, j) => j !== i)));

  // ---------- Totales del servidor, con espera ----------
  const [preview, setPreview] = useState<QuotePreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [calculando, setCalculando] = useState(false);
  const peticion = useRef(0);
  const lv = useMemo(() => lineasValidas(b.lines).lines, [b.lines]);
  const firmaPreview = JSON.stringify([lv, b.discountPct, b.depositPct]);
  useEffect(() => {
    const disc = parseDecimal(b.discountPct || '0');
    const dep = parseDecimal(b.depositPct || '100');
    if (disc == null || dep == null || disc > 100 || dep > 100) return;
    const n = ++peticion.current;
    setCalculando(true);
    const t = window.setTimeout(() => {
      api
        .post<QuotePreviewResponse>('/quotes/preview', { lines: lv, discountPct: disc, depositPct: dep })
        .then((r) => {
          if (n !== peticion.current) return;
          setPreview(r);
          setPreviewError(null);
        })
        .catch((e: Error) => {
          if (n !== peticion.current) return;
          setPreviewError(e.message);
        })
        .finally(() => {
          if (n === peticion.current) setCalculando(false);
        });
    }, 350);
    return () => window.clearTimeout(t);
    // La firma resume líneas, descuento y anticipo: es lo único que cambia los totales.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firmaPreview]);

  const importeLinea = (l: LineaEd): number | null => {
    if (!preview) return null;
    const r = preview.lines.find((x) => x.id === l.id);
    if (r) return r.amountCents;
    // Si el servidor no devuelve los id, por posición entre las líneas válidas.
    const k = lv.findIndex((x) => x.id === l.id);
    return k >= 0 && preview.lines[k] && !preview.lines[k].id ? preview.lines[k].amountCents : null;
  };

  // ---------- Guardar ----------
  const guardar = useMutation({
    mutationFn: (input: QuoteInput) =>
      id ? api.patch<{ quote: QuoteAdmin }>(`/quotes/${id}`, input) : api.post<{ quote: QuoteAdmin }>('/quotes', input),
    onSuccess: (r) => {
      borrarCopia(id);
      queryClient.invalidateQueries({ queryKey: ['quotes'] });
      queryClient.setQueryData(['quote', r.quote.id], (prev: QuoteDetailResponse | undefined) => (prev ? { ...prev, quote: r.quote } : prev));
      queryClient.invalidateQueries({ queryKey: ['quote', r.quote.id] });
      toast(id ? 'Cambios guardados' : 'Presupuesto creado como borrador', 'ok');
      navigate(`/quotes/${r.quote.id}`);
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.errors) setErrores(err.errors);
      toast(
        err instanceof ApiError && err.status > 0
          ? err.message
          : 'No se ha podido guardar. Los cambios se conservan en este navegador; vuelve a intentarlo.',
        'err',
      );
    },
  });

  const onGuardar = () => {
    const r = aInput(b);
    setErrores(r.errores);
    if (!r.input) {
      toast('Revisa los campos marcados', 'err');
      // Lleva la vista al primer campo con error.
      window.requestAnimationFrame(() => document.querySelector('[aria-invalid="true"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
      return;
    }
    guardar.mutate(r.input);
  };

  const err = (k: string) => errores[k] ?? null;
  const enviado = !!quote?.sentAt;
  const titulo = quote ? `Editar ${quote.number}` : 'Nuevo presupuesto';
  const volver = quote ? `/quotes/${quote.id}` : '/quotes';

  return (
    <div className="mx-auto max-w-[70rem] px-4 py-7 sm:px-8 sm:py-8">
      <Link to={volver} className="mb-4 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-txt max-sm:py-2">
        <ArrowLeft size={13} /> {quote ? quote.number : 'Presupuestos'}
      </Link>
      <PageHeader eyebrow="Presupuestos" title={titulo} className="mb-5" />

      {copia && (
        <div role="status" className="mb-5 flex flex-col gap-3 rounded-xl border border-warn/30 bg-warn/[.08] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-start gap-2 text-sm text-txt">
            <History size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
            <span>Hay cambios sin guardar de una sesión anterior ({fechaHora(copia.ts)}).</span>
          </p>
          <div className="flex shrink-0 gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                borrarCopia(id);
                setCopia(null);
              }}
            >
              Descartar
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setB(copia.b);
                setCopia(null);
              }}
            >
              Recuperar
            </Button>
          </div>
        </div>
      )}

      {enviado && quote && (
        <div className="mb-5 flex items-start gap-2 rounded-xl border border-line bg-surface2/60 px-4 py-3 text-xs leading-5 text-sub">
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" aria-hidden />
          <span>
            Este presupuesto ya se ha enviado. El cliente seguirá viendo la versión {quote.version} hasta el próximo envío desde la ficha.
          </span>
        </div>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start">
        <div className="flex min-w-0 flex-col gap-5">
          {/* ---------- Cliente ---------- */}
          <section className="card p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-base font-semibold">Cliente</h2>
              <Segmented
                size="sm"
                label="Tipo de cliente"
                value={b.modoCliente}
                onChange={(k) => set({ modoCliente: k, workspaceId: k === 'nuevo' ? '' : b.workspaceId })}
                options={[
                  { key: 'cuenta', label: 'Cuenta existente' },
                  { key: 'nuevo', label: 'Cliente nuevo' },
                ]}
              />
            </div>
            {b.modoCliente === 'cuenta' && (
              <div className="mb-4">
                <Field
                  label="Cuenta"
                  error={err('workspaceId')}
                  hint={workspaces.isError ? 'No se han podido cargar las cuentas.' : 'Al elegirla se rellenan sus datos; puedes corregirlos para este presupuesto.'}
                >
                  <select
                    className="input"
                    value={b.workspaceId}
                    aria-invalid={!!err('workspaceId')}
                    onChange={(e) => {
                      const ws = cuentas.find((w) => w.id === e.target.value);
                      if (ws) setB((prev) => rellenarDesdeCuenta(prev, ws));
                      else set({ workspaceId: '' });
                    }}
                  >
                    <option value="">{workspaces.isLoading ? 'Cargando cuentas…' : 'Elige una cuenta'}</option>
                    {cuentas.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            )}
            {b.modoCliente === 'nuevo' && (
              <p className="mb-4 text-xs leading-5 text-subtle">
                Si el cliente acepta, se crea su cuenta con estos datos (o se usa la que ya tenga ese correo electrónico).
              </p>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Empresa o persona" error={err('customerName')}>
                <input className="input" value={b.customerName} aria-invalid={!!err('customerName')} onChange={(e) => set({ customerName: e.target.value })} placeholder="Ej.: Acme S.L." />
              </Field>
              <Field label="Persona de contacto" error={err('contactName')}>
                <input className="input" value={b.contactName} onChange={(e) => set({ contactName: e.target.value })} />
              </Field>
              <Field label="Correo electrónico" error={err('email')} hint="Necesario para enviar el presupuesto.">
                <input
                  className="input"
                  type="email"
                  autoComplete="off"
                  autoCapitalize="none"
                  value={b.email}
                  aria-invalid={!!err('email')}
                  onChange={(e) => set({ email: e.target.value })}
                  placeholder="Ej.: nombre@empresa.com"
                />
              </Field>
              <Field label="Teléfono" error={err('phone')}>
                <input className="input" type="tel" value={b.phone} onChange={(e) => set({ phone: e.target.value })} />
              </Field>
              <Field label="NIF / CIF" error={err('taxId')} hint="Opcional: el cliente indica el NIF al aceptar.">
                <input className="input" value={b.taxId} onChange={(e) => set({ taxId: e.target.value })} />
              </Field>
              <Field label="País" error={err('country')}>
                <select className="input" value={b.country} onChange={(e) => set({ country: e.target.value })}>
                  {COUNTRY_OPTIONS.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <div className="mt-3">
              <Field label="Domicilio fiscal" error={err('address')}>
                <textarea className="input min-h-14" value={b.address} onChange={(e) => set({ address: e.target.value })} />
              </Field>
            </div>
          </section>

          {/* ---------- Contenido ---------- */}
          <section className="card p-5">
            <h2 className="mb-4 text-base font-semibold">Contenido</h2>
            <Field label="Título" error={err('title')} hint="El título que lee el cliente. Por ejemplo: «Web corporativa y correo profesional».">
              <input className="input" value={b.title} aria-invalid={!!err('title')} onChange={(e) => set({ title: e.target.value })} />
            </Field>

            <div className="mt-5 flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold">Líneas</h3>
              {err('lines') && <span className="text-xs text-err">{err('lines')}</span>}
            </div>
            <ol className="mt-2 flex flex-col gap-3">
              {b.lines.map((l, i) => {
                const importe = importeLinea(l);
                return (
                  <li key={l.id} className="rounded-xl border border-line bg-surface2/40 p-3">
                    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9.375rem]">
                      <Field label={`Concepto ${i + 1}`} error={err(`lines.${i}.label`)}>
                        <input
                          className="input"
                          value={l.label}
                          maxLength={160}
                          aria-invalid={!!err(`lines.${i}.label`)}
                          onChange={(e) => setLinea(i, { label: e.target.value })}
                          placeholder="Ej.: Diseño y desarrollo de la web"
                        />
                      </Field>
                      <Field label="Periodo">
                        <select className="input" value={l.period} onChange={(e) => setLinea(i, { period: e.target.value as QuotePeriod })}>
                          {(Object.keys(PERIOD_LABEL) as QuotePeriod[]).map((p) => (
                            <option key={p} value={p}>
                              {PERIOD_LABEL[p]}
                            </option>
                          ))}
                        </select>
                      </Field>
                    </div>
                    {(() => {
                      const prov = provisionDeLinea(l);
                      const texto = prov ? textoActiva(prov, Math.max(1, parseDecimal(l.qty) ?? 1), ctxActiva) : null;
                      return texto ? (
                        <p className="mt-2 flex items-start gap-1.5 text-xs text-acc-soft">
                          <Zap size={12} className="mt-0.5 shrink-0" aria-hidden />
                          <span>Activa: {texto.charAt(0).toLowerCase() + texto.slice(1)}</span>
                        </p>
                      ) : null;
                    })()}
                    <div className="mt-3">
                      <Field label="Descripción" hint="Opcional. Aparece bajo el concepto.">
                        <textarea
                          className="input min-h-[2.375rem]"
                          rows={1}
                          maxLength={600}
                          value={l.description}
                          onChange={(e) => setLinea(i, { description: e.target.value })}
                        />
                      </Field>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-[5.625rem_8.125rem_5.625rem_minmax(0,1fr)] sm:items-end">
                      <Field label="Cantidad" error={err(`lines.${i}.qty`)}>
                        <input
                          className="input tnum"
                          inputMode="decimal"
                          value={l.qty}
                          aria-invalid={!!err(`lines.${i}.qty`)}
                          onChange={(e) => setLinea(i, { qty: e.target.value })}
                        />
                      </Field>
                      <Field label="Precio (€)" error={err(`lines.${i}.unitCents`)}>
                        <input
                          className="input tnum"
                          inputMode="decimal"
                          value={l.precio}
                          aria-invalid={!!err(`lines.${i}.unitCents`)}
                          onChange={(e) => setLinea(i, { precio: e.target.value })}
                          placeholder="0,00"
                        />
                      </Field>
                      <Field label="IVA (%)" error={err(`lines.${i}.taxRate`)}>
                        <input
                          className="input tnum"
                          inputMode="decimal"
                          value={l.taxRate}
                          aria-invalid={!!err(`lines.${i}.taxRate`)}
                          onChange={(e) => setLinea(i, { taxRate: e.target.value })}
                        />
                      </Field>
                      {/* En el móvil, en su propia línea: con los tres botones al lado, el importe no cabe en media. */}
                      <div className="flex items-end justify-between gap-2 max-sm:col-span-2 sm:justify-end">
                        <span className="min-w-0 pb-2 sm:text-right">
                          <span className="block text-micro text-subtle">Importe sin IVA</span>
                          <span className={cx('tnum text-sm font-semibold', calculando && 'opacity-60')}>
                            {importe != null ? dinero(importe, b.currency) : '—'}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center">
                          <button
                            type="button"
                            className="press rounded-md p-2 text-subtle hover:bg-surface2 hover:text-txt disabled:opacity-30"
                            onClick={() => moverLinea(i, -1)}
                            disabled={i === 0}
                            aria-label={`Subir la línea ${i + 1}`}
                            title="Subir"
                          >
                            <ArrowUp size={14} />
                          </button>
                          <button
                            type="button"
                            className="press rounded-md p-2 text-subtle hover:bg-surface2 hover:text-txt disabled:opacity-30"
                            onClick={() => moverLinea(i, 1)}
                            disabled={i === b.lines.length - 1}
                            aria-label={`Bajar la línea ${i + 1}`}
                            title="Bajar"
                          >
                            <ArrowDown size={14} />
                          </button>
                          <button
                            type="button"
                            className="press rounded-md p-2 text-subtle hover:bg-err/10 hover:text-err"
                            onClick={() => quitarLinea(i)}
                            aria-label={`Eliminar la línea ${i + 1}`}
                            title="Eliminar línea"
                          >
                            <Trash2 size={14} />
                          </button>
                        </span>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
              <Button variant="secondary" size="sm" onClick={() => set({ lines: [...b.lines, lineaVacia(iva)] })}>
                <Plus size={13} /> Añadir línea libre
              </Button>
              <label className="min-w-0 sm:w-72">
                <span className="sr-only">Añadir una línea del catálogo</span>
                <select
                  className="input h-mini"
                  value=""
                  disabled={catalogo.length === 0}
                  onChange={(e) => {
                    const p = catalogo.find((x) => x.id === e.target.value);
                    if (!p) return;
                    const linea: LineaEd = {
                      id: idLinea(),
                      label: p.name,
                      description: p.description ?? '',
                      qty: '1',
                      precio: eurosTexto(p.price_cents),
                      taxRate: decimalTexto(p.tax_exempt ? 0 : p.tax_rate ?? iva),
                      period: periodoDeProducto(p),
                      productId: p.id,
                    };
                    // Una primera línea vacía se sustituye en vez de quedarse colgando.
                    setB((prev) => {
                      const soloVacia = prev.lines.length === 1 && !prev.lines[0].label.trim() && !prev.lines[0].precio.trim();
                      return conLineas(prev, soloVacia ? [linea] : [...prev.lines, linea]);
                    });
                  }}
                >
                  <option value="">
                    {products.isLoading ? 'Cargando catálogo…' : catalogo.length === 0 ? 'El catálogo no tiene productos de precio fijo' : 'Añadir del catálogo…'}
                  </option>
                  <OpcionesDeCatalogo productos={catalogo} />
                </select>
              </label>
            </div>
          </section>

          {/* ---------- Condiciones económicas ---------- */}
          <section className="card p-5">
            <h2 className="mb-4 text-base font-semibold">Condiciones económicas</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Descuento (%)" error={err('discountPct')} hint="Rebaja la base de todas las líneas.">
                <input className="input tnum" inputMode="decimal" value={b.discountPct} aria-invalid={!!err('discountPct')} onChange={(e) => set({ discountPct: e.target.value })} />
              </Field>
              <Field label="Se cobra al aceptar (%)" error={err('depositPct')} hint="Parte del pago único. 100 = todo; 50 = anticipo de la mitad.">
                <input className="input tnum" inputMode="decimal" value={b.depositPct} aria-invalid={!!err('depositPct')} onChange={(e) => set({ depositPct: e.target.value })} />
              </Field>
              <Field label="Válido hasta" error={err('validUntil')}>
                <input className="input tnum" type="date" value={b.validUntil} onChange={(e) => set({ validUntil: e.target.value })} />
              </Field>
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <Field label="Inicio de las cuotas y los servicios" group hint={inicioServicios(b.recurringStart).texto}>
                <Segmented
                  size="sm"
                  label="Inicio de las cuotas y los servicios"
                  value={b.recurringStart}
                  onChange={(k) => set({ recurringStart: k })}
                  options={INICIO_SERVICIOS.map((o) => ({ key: o.key, label: o.label }))}
                />
              </Field>
              <Field label="Plan de alojamiento" hint="Opcional. Se asigna a la cuenta al iniciar las cuotas.">
                <select className="input" value={b.planId} onChange={(e) => set({ planId: e.target.value })}>
                  <option value="">Sin plan</option>
                  {(plans.data?.plans ?? [])
                    .filter((p) => !p.archived || p.id === b.planId)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                </select>
              </Field>
            </div>
          </section>

          {/* ---------- Textos ---------- */}
          <section className="card p-5">
            <h2 className="mb-4 text-base font-semibold">Textos para el cliente</h2>
            <TextoConDefecto
              label="Introducción"
              value={b.intro}
              porDefecto={settings?.defaultIntro ?? ''}
              onChange={(v) => set({ intro: v })}
              error={err('intro')}
            />
            <div className="mt-3">
              <CondicionesDelPresupuesto value={b.terms} settings={settings} onChange={(v) => set({ terms: v })} error={err('terms')} />
            </div>
          </section>

          <section className="card p-5">
            <h2 className="text-base font-semibold">Nota interna</h2>
            <p className="mb-3 mt-0.5 text-xs text-subtle">Información de uso interno. No figura en el presupuesto ni en el PDF.</p>
            <label className="block">
              <span className="sr-only">Nota interna</span>
              <textarea className="input min-h-16" value={b.notesInternal} onChange={(e) => set({ notesInternal: e.target.value })} />
            </label>
          </section>
        </div>

        {/* ---------- Resumen ---------- */}
        <aside className="min-w-0 lg:sticky lg:top-20">
          <section className="card p-5">
            <h2 className="flex items-center justify-between text-base font-semibold">
              Totales
              {calculando && <span className="text-xs font-normal text-subtle">Calculando…</span>}
            </h2>
            {previewError ? (
              <p role="alert" className="mt-3 text-xs leading-5 text-err">
                No se han podido calcular los totales: {previewError}
              </p>
            ) : preview ? (
              <div className={cx('mt-3 transition-opacity', calculando && 'opacity-60')}>
                <TotalesPresupuesto totals={preview.totals} currency={b.currency} depositPct={parseDecimal(b.depositPct) ?? 100} />
              </div>
            ) : (
              <div className="mt-3 flex flex-col gap-2" aria-busy>
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-2/3" />
              </div>
            )}
            <p className="mt-3 text-micro leading-4 text-subtle">Calculados por el servidor con la misma regla que las facturas.</p>
            <div className="mt-4 flex flex-col gap-2">
              <Button onClick={onGuardar} loading={guardar.isPending} disabled={!dirty && !!quote}>
                {quote ? 'Guardar cambios' : 'Guardar borrador'}
              </Button>
              <Button variant="ghost" onClick={() => navigate(volver)}>
                Cancelar
              </Button>
            </div>
            {Object.keys(errores).length > 0 && (
              <p role="alert" className="mt-3 text-xs text-err">
                Hay {Object.keys(errores).length === 1 ? 'un campo' : `${Object.keys(errores).length} campos`} por revisar.
              </p>
            )}
          </section>
        </aside>
      </div>

      <EditorBar
        dirty={dirty}
        saving={guardar.isPending}
        onSave={onGuardar}
        onDiscard={() => {
          setB(base);
          setErrores({});
          borrarCopia(id);
        }}
        saveLabel={quote ? 'Guardar cambios' : 'Guardar borrador'}
      />
    </div>
  );
}

/**
 * Cada tipo de presupuesto tiene sus condiciones, de Legal: se eligen aquí y se
 * pueden retocar. Un texto que no es ninguno de ellos sale como «Texto propio».
 */
function CondicionesDelPresupuesto({ value, settings, onChange, error }: { value: string; settings: QuoteSettings | undefined; onChange: (v: string) => void; error: string | null }) {
  const tipos = settings ? TIPOS_CONDICIONES.filter((t) => settings[t.clave]?.trim()) : [];
  const actual = settings ? tipos.find((t) => settings[t.clave].trim() === value.trim())?.clave : undefined;
  return (
    <div className="grid gap-3">
      {settings && tipos.length > 0 && (
        <Field label="Tipo de condiciones" hint="Al elegir un tipo se sustituye todo el texto.">
          <select className="input" value={actual ?? ''} onChange={(e) => onChange(settings[e.target.value as (typeof tipos)[number]['clave']])}>
            {!actual && (
              <option value="" disabled>
                {value.trim() ? 'Texto propio' : 'Sin condiciones'}
              </option>
            )}
            {tipos.map((t) => (
              <option key={t.clave} value={t.clave}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field label="Condiciones" error={error}>
        <textarea className="input min-h-24" value={value} onChange={(e) => onChange(e.target.value)} />
      </Field>
    </div>
  );
}

function TextoConDefecto({
  label,
  value,
  porDefecto,
  onChange,
  error,
}: {
  label: string;
  value: string;
  porDefecto: string;
  onChange: (v: string) => void;
  error: string | null;
}) {
  const distinto = porDefecto.trim() !== '' && value.trim() !== porDefecto.trim();
  // El botón va fuera del <label>: dentro, pulsarlo también llevaba el foco al campo.
  return (
    <div className="relative">
      <Field label={label} error={error}>
        <textarea className="input min-h-24" value={value} onChange={(e) => onChange(e.target.value)} />
      </Field>
      {distinto && (
        <button type="button" className="tap absolute right-0 top-0 text-xs font-medium text-acc-soft hover:underline" onClick={() => onChange(porDefecto)}>
          Usar el texto por defecto
        </button>
      )}
    </div>
  );
}
