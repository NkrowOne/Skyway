import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, usePrefetchQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ChevronDown, ChevronUp } from 'lucide-react';
import { api, ApiError } from '../api';
import { Button, ConfirmModal, ErrorState, Field, Modal, PageHeader, Segmented, Skeleton, useToast } from '../components/ui';
import { ParaQuien } from '../components/lanzar/ParaQuien';
import { QueNecesita } from '../components/lanzar/QueNecesita';
import { QueTiene } from '../components/lanzar/QueTiene';
import { LineaResumen, Resumen } from '../components/lanzar/Resumen';
import { useTotales } from '../components/lanzar/useTotales';
import { DIA_MS, INICIO_SERVICIOS, QuotePreviewResponse, dinero, fechaInput, inicioServicios, parseDecimal, conAltaDeWebEnDosPagos, condicionesDeWeb } from '../negocio';
import {
  Condiciones,
  Errores,
  EstadoLanzamiento,
  LaunchMode,
  LaunchOptions,
  LaunchResponse,
  WorkspaceServices,
  cuerpoLanzamiento,
  erroresDelServidor,
  estadoInicial,
  lineasParaTotales,
  planDeActivacion,
  ponerCantidad,
  ponerPrecio,
  productosLanzables,
  resumenCondiciones,
  serviciosQueryKey,
  validarLanzamiento,
} from '../lanzamiento';
import { BillingProfileResponse, Workspace } from '../types';
import { cx } from '../utils';

/*
 * «Lanzar cliente»: alta o ampliación desde un único sitio. A la izquierda se
 * elige (para quién, qué tiene, qué necesita, condiciones); a la derecha, el
 * resumen fijo con el total y lo que se activará. En móvil el resumen es una
 * barra inferior que abre una hoja.
 *
 * Todo sale como un presupuesto (`POST /api/launch`): borrador, enviado o
 * «Activar ya» (aceptado en nombre del cliente). Así cada cambio de servicio
 * deja su rastro de facturación.
 */

export interface LanzamientoNavState {
  lanzamiento: Pick<LaunchResponse, 'sent' | 'accepted' | 'account' | 'warnings' | 'url'> & { mode: LaunchMode };
}

const CAMPOS_CONDICIONES = ['title', 'discountPct', 'depositPct', 'validUntil', 'recurringStart', 'notesInternal'];

export default function LanzarPage() {
  const [params] = useSearchParams();
  const opciones = useQuery({ queryKey: ['launch-options'], queryFn: () => api.get<LaunchOptions>('/launch/options'), staleTime: 30_000 });
  const perfil = useQuery({ queryKey: ['billing-profile'], queryFn: () => api.get<BillingProfileResponse>('/billing/profile'), staleTime: 60_000 });
  // La usa el formulario, que no se monta hasta tener las opciones: se pide ya, a la vez.
  usePrefetchQuery({ queryKey: ['workspaces'], queryFn: () => api.get<{ workspaces: Workspace[] }>('/workspaces'), staleTime: 30_000 });

  if (opciones.isError) {
    return (
      <div className="mx-auto max-w-[75rem] px-4 py-7 sm:px-8 sm:py-8">
        <PageHeader eyebrow="Cuentas y clientes" title="Lanzar cliente" className="mb-6" />
        <div className="card">
          <ErrorState title="No se han podido cargar el catálogo y las opciones" error={opciones.error} onRetry={() => opciones.refetch()} retrying={opciones.isFetching} />
        </div>
      </div>
    );
  }
  if (!opciones.data || perfil.isLoading) {
    return (
      <div className="mx-auto max-w-[75rem] px-4 py-7 sm:px-8 sm:py-8" aria-busy>
        <Skeleton className="h-8 w-56" />
        <div className="mt-6 grid gap-5 lg:grid-cols-[minmax(0,1fr)_22.5rem]">
          <div className="flex flex-col gap-5">
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-96 w-full" />
          </div>
          <Skeleton className="h-80 w-full max-lg:hidden" />
        </div>
      </div>
    );
  }
  const workspaceParam = params.get('workspace') ?? '';
  return (
    <Lanzador
      key={workspaceParam}
      opciones={opciones.data}
      currencyPerfil={perfil.data?.profile.currency || 'EUR'}
      iva={perfil.data?.profile.vatRate ?? 21}
      workspaceParam={workspaceParam}
    />
  );
}

function totalCorto(p: QuotePreviewResponse | null, currency: string): string {
  if (!p) return '—';
  const partes: string[] = [];
  if (p.totals.once.totalCents) partes.push(dinero(p.totals.once.totalCents, currency));
  if (p.totals.monthly.totalCents) partes.push(`${dinero(p.totals.monthly.totalCents, currency)}/mes`);
  if (p.totals.yearly.totalCents) partes.push(`${dinero(p.totals.yearly.totalCents, currency)}/año`);
  return partes.length ? partes.join(' + ') : dinero(0, currency);
}

function Lanzador({ opciones, currencyPerfil, iva, workspaceParam }: { opciones: LaunchOptions; currencyPerfil: string; iva: number; workspaceParam: string }) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [inicial] = useState<EstadoLanzamiento>(() => estadoInicial(fechaInput(Date.now() + opciones.quoteDefaults.validDays * DIA_MS), workspaceParam, opciones.quoteDefaults.recurringStart ?? 'on_payment'));
  const [e, setE] = useState<EstadoLanzamiento>(inicial);
  const [errores, setErrores] = useState<Errores>({});
  const [condAbiertas, setCondAbiertas] = useState(false);
  const [hoja, setHoja] = useState(false);
  const [confirmando, setConfirmando] = useState(false);
  const [aceptadoPor, setAceptadoPor] = useState('');
  const [nota, setNota] = useState('');
  const [pendiente, setPendiente] = useState<LaunchMode | null>(null);
  const terminado = useRef(false);

  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: () => api.get<{ workspaces: Workspace[] }>('/workspaces'), staleTime: 30_000 });
  const cuenta = e.modo === 'existente' ? (workspaces.data?.workspaces.find((w) => w.id === e.workspaceId) ?? null) : null;
  const servicios = useQuery({
    queryKey: serviciosQueryKey(cuenta?.id ?? ''),
    queryFn: () => api.get<WorkspaceServices>(`/workspaces/${cuenta!.id}/services`),
    enabled: !!cuenta,
    staleTime: 15_000,
  });
  const serviciosCuenta = cuenta ? (servicios.data ?? null) : null;

  const productos = useMemo(() => productosLanzables(opciones.products), [opciones.products]);
  const currency = (serviciosCuenta?.currency ?? currencyPerfil).toUpperCase();
  const ctx = useMemo(() => ({ plans: opciones.plans, mailPlans: opciones.mail.plans, currency }), [opciones.plans, opciones.mail.plans, currency]);

  const lineas = useMemo(() => lineasParaTotales(e, productos), [e, productos]);
  const { preview, error: previewError, calculando } = useTotales(lineas, e.condiciones.discountPct, e.condiciones.depositPct);
  const activaciones = useMemo(() => planDeActivacion(e, productos, ctx, serviciosCuenta), [e, productos, ctx, serviciosCuenta]);
  const resumenLineas: LineaResumen[] = lineas.map((l) => ({ key: l.id, nombre: l.label, qty: l.qty, periodo: l.period }));

  const dirty = JSON.stringify(e) !== JSON.stringify(inicial);
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (ev: BeforeUnloadEvent) => {
      if (terminado.current) return;
      ev.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [dirty]);

  // Un error se borra en cuanto se toca su campo: si no, el aviso se queda aunque ya esté bien.
  const limpiar = useCallback((...claves: string[]) => {
    setErrores((prev) => {
      if (!claves.some((k) => prev[k])) return prev;
      const next = { ...prev };
      for (const k of claves) delete next[k];
      return next;
    });
  }, []);
  const setCond = (patch: Partial<Condiciones>) => {
    setE((prev) => ({ ...prev, condiciones: { ...prev.condiciones, ...patch } }));
    limpiar(...Object.keys(patch));
  };

  const lanzar = useMutation({
    mutationFn: (body: ReturnType<typeof cuerpoLanzamiento>) => api.post<LaunchResponse>('/launch', body),
    onSuccess: (r, body) => {
      terminado.current = true;
      setConfirmando(false);
      setHoja(false);
      queryClient.invalidateQueries({ queryKey: ['quotes'] });
      queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      queryClient.invalidateQueries({ queryKey: ['workspace-services'] });
      const mensaje =
        body.mode === 'activate'
          ? r.accepted
            ? `${r.quote.number} aceptado: se están activando los servicios`
            : `${r.quote.number} creado, pero no se ha podido activar`
          : body.mode === 'send'
            ? r.sent
              ? `${r.quote.number} enviado al cliente`
              : `${r.quote.number} creado`
            : `Borrador ${r.quote.number} creado`;
      toast(mensaje, r.warnings.length ? 'err' : 'ok');
      const state: LanzamientoNavState = { lanzamiento: { mode: body.mode, sent: r.sent, accepted: r.accepted, account: r.account, warnings: r.warnings, url: r.url } };
      navigate(body.mode === 'draft' && r.warnings.length === 0 ? `/quotes/${r.quote.id}/edit` : `/quotes/${r.quote.id}`, { state });
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.errors) setErrores(erroresDelServidor(err.errors, e, productos));
      toast(err instanceof ApiError && err.status > 0 ? err.message : 'No se ha podido lanzar. Revisa la conexión y vuelve a intentarlo.', 'err');
    },
    onSettled: () => setPendiente(null),
  });

  const irAlPrimerError = () => {
    setHoja(false);
    window.requestAnimationFrame(() => document.querySelector('[aria-invalid="true"], [data-error="true"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  };

  const salir = (mode: LaunchMode) => {
    if (lanzar.isPending) return;
    const err = validarLanzamiento(e, productos);
    setErrores(err);
    if (Object.keys(err).length > 0) {
      if (CAMPOS_CONDICIONES.some((k) => err[k])) setCondAbiertas(true);
      toast('Revisa los campos marcados', 'err');
      irAlPrimerError();
      return;
    }
    if (mode === 'activate') {
      setHoja(false);
      setConfirmando(true);
      return;
    }
    setPendiente(mode);
    lanzar.mutate(cuerpoLanzamiento(e, productos, mode));
  };

  const activarYa = () => {
    if (lanzar.isPending) return;
    setPendiente('activate');
    lanzar.mutate(cuerpoLanzamiento(e, productos, 'activate', { acceptedBy: aceptadoPor, note: nota }));
  };

  const numErrores = Object.keys(errores).length;
  const condConError = CAMPOS_CONDICIONES.some((k) => errores[k]);
  const condVisibles = condAbiertas || condConError;
  const depositPct = parseDecimal(e.condiciones.depositPct || '100') ?? 100;

  const resumen = (fijo: boolean) => (
    <Resumen
      lineas={resumenLineas}
      preview={preview}
      previewError={previewError}
      calculando={calculando}
      currency={currency}
      depositPct={depositPct}
      activaciones={activaciones}
      canSendMail={opciones.canSendMail}
      pendiente={pendiente}
      numErrores={numErrores}
      onSalir={salir}
      fijo={fijo}
    />
  );

  const err = (k: string) => errores[k] ?? null;
  const nombreCliente = e.modo === 'existente' ? cuenta?.name : e.cliente.name.trim();

  return (
    <div className="mx-auto max-w-[75rem] px-4 pb-28 pt-7 sm:px-6 sm:pt-10 lg:pb-10">
      <Link to="/workspaces" className="mb-4 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-txt max-sm:py-2">
        <ArrowLeft size={13} /> Cuentas y clientes
      </Link>
      <PageHeader
        eyebrow="Cuentas y clientes"
        title="Lanzar cliente"
        description="Los servicios se activan cuando el cliente acepta el presupuesto."
        className="mb-6"
      />

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1fr)_22.5rem] lg:items-start">
        <div className="flex min-w-0 flex-col gap-5">
          <ParaQuien
            estado={e}
            errores={errores}
            onModo={(modo) => {
              setE((prev) => ({ ...prev, modo }));
              limpiar('workspaceId', 'customer.name', 'customer.email');
            }}
            onCuenta={(id) => {
              setE((prev) => ({ ...prev, workspaceId: id }));
              limpiar('workspaceId');
            }}
            onCliente={(patch) => {
              setE((prev) => ({ ...prev, cliente: { ...prev.cliente, ...patch } }));
              limpiar(...Object.keys(patch).map((k) => `customer.${k}`));
            }}
          />

          {cuenta && (
            <section className="card">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
                <h2 className="text-base font-semibold">Servicios contratados</h2>
                <Link to={`/workspaces/${cuenta.id}`} className="text-xs font-medium text-acc-soft hover:underline">
                  Abrir la ficha
                </Link>
              </div>
              <QueTiene workspaceId={cuenta.id} />
            </section>
          )}

          <QueNecesita
            productos={productos}
            elecciones={e.elecciones}
            libres={e.libres}
            errores={errores}
            ctx={ctx}
            servicios={serviciosCuenta}
            iva={iva}
            onCantidad={(id, n) => {
              setE((prev) => {
                const next = { ...prev, elecciones: ponerCantidad(prev.elecciones, id, n) };
                const hay = (x: EstadoLanzamiento) => conAltaDeWebEnDosPagos(lineasParaTotales(x, productos).map((l) => ({ ...l, precio: l.unitCents })));
                return { ...next, condiciones: condicionesDeWeb(next.condiciones, hay(prev), hay(next), opciones.quoteDefaults.recurringStart ?? 'on_payment') };
              });
              limpiar('items', `item.${id}`);
            }}
            onPrecio={(id, v) => {
              setE((prev) => ({ ...prev, elecciones: ponerPrecio(prev.elecciones, id, v) }));
              limpiar(`item.${id}`);
            }}
            onLibres={(libres) => {
              setE((prev) => ({ ...prev, libres }));
              limpiar('items');
            }}
          />

          <section className="card" data-error={condConError || undefined}>
            <button
              type="button"
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
              aria-expanded={condVisibles}
              onClick={() => setCondAbiertas(!condVisibles)}
            >
              <span className="min-w-0">
                <span className="block text-base font-semibold">Condiciones</span>
                {!condVisibles && <span className="mt-0.5 block truncate text-xs text-subtle">{resumenCondiciones(e.condiciones, e.modo)}</span>}
              </span>
              <ChevronDown size={16} className={cx('shrink-0 text-subtle transition-transform', condVisibles && 'rotate-180')} aria-hidden />
            </button>
            {condVisibles && (
              <div className="flex flex-col gap-3 border-t border-line p-4">
                <Field label="Título" error={err('title')} hint="El título que lee el cliente.">
                  <input
                    className="input"
                    maxLength={160}
                    value={e.condiciones.title}
                    aria-invalid={!!err('title')}
                    placeholder={e.modo === 'existente' ? 'Ampliación de servicios' : 'Alta de servicios'}
                    onChange={(ev) => setCond({ title: ev.target.value })}
                  />
                </Field>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <Field label="Descuento (%)" error={err('discountPct')}>
                    <input className="input tnum" inputMode="decimal" value={e.condiciones.discountPct} aria-invalid={!!err('discountPct')} onChange={(ev) => setCond({ discountPct: ev.target.value })} />
                  </Field>
                  <Field label="Anticipo (%)" error={err('depositPct')} hint="Del pago único. 100 = todo al aceptar.">
                    <input className="input tnum" inputMode="decimal" value={e.condiciones.depositPct} aria-invalid={!!err('depositPct')} onChange={(ev) => setCond({ depositPct: ev.target.value })} />
                  </Field>
                  <div className="col-span-2 sm:col-span-1">
                    <Field label="Válido hasta" error={err('validUntil')}>
                      <input className="input tnum" type="date" value={e.condiciones.validUntil} aria-invalid={!!err('validUntil')} onChange={(ev) => setCond({ validUntil: ev.target.value })} />
                    </Field>
                  </div>
                </div>
                <Field
                  label="Inicio de los servicios"
                  group
                  hint={
                    e.condiciones.recurringStart === 'on_payment'
                      ? `${inicioServicios('on_payment').texto} Con «Activar ahora», las cuotas y los servicios comienzan en ese momento.`
                      : inicioServicios(e.condiciones.recurringStart).texto
                  }
                >
                  <Segmented
                    size="sm"
                    label="Inicio de los servicios"
                    value={e.condiciones.recurringStart}
                    onChange={(k) => setCond({ recurringStart: k })}
                    options={INICIO_SERVICIOS.map((o) => ({ key: o.key, label: o.label }))}
                  />
                </Field>
                <Field label="Nota interna" hint="Solo la ve la administración.">
                  <textarea className="input min-h-16" maxLength={4000} value={e.condiciones.notesInternal} onChange={(ev) => setCond({ notesInternal: ev.target.value })} />
                </Field>
              </div>
            )}
          </section>
        </div>

        {/* Escritorio: resumen fijo a la derecha. */}
        <aside className="min-w-0 max-lg:hidden lg:sticky lg:top-6">
          <section className="card flex max-h-[calc(100dvh-9rem)] flex-col p-4">
            <h2 className="mb-1 flex items-center justify-between text-base font-semibold">
              Resumen
              {calculando && <span className="text-xs font-normal text-subtle">Calculando…</span>}
            </h2>
            <p className="mb-4 truncate text-xs text-subtle">{nombreCliente ? `Para ${nombreCliente}` : 'Sin cliente elegido'}</p>
            {resumen(true)}
          </section>
        </aside>
      </div>

      {/* Móvil: barra inferior con el total que abre el resumen completo. */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface/95 px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 backdrop-blur-xl lg:hidden">
        <div className="mx-auto flex max-w-[75rem] items-center justify-between gap-3">
          <button type="button" className="min-w-0 text-left" onClick={() => setHoja(true)} aria-label="Ver el resumen">
            <span className="flex items-center gap-1 text-xs text-subtle">
              {resumenLineas.length === 0 ? 'Sin selección' : `${resumenLineas.length} ${resumenLineas.length === 1 ? 'línea' : 'líneas'}`}
              <ChevronUp size={12} aria-hidden />
            </span>
            <span className={cx('block truncate text-sm font-semibold tnum', calculando && 'opacity-60')}>{totalCorto(preview, currency)}</span>
          </button>
          <Button onClick={() => setHoja(true)} className="shrink-0">
            Revisar y lanzar
          </Button>
        </div>
      </div>

      <Modal open={hoja} onClose={() => setHoja(false)} title="Resumen">
        <p className="-mt-1 mb-4 truncate text-xs text-subtle">{nombreCliente ? `Para ${nombreCliente}` : 'Sin cliente elegido'}</p>
        {resumen(false)}
      </Modal>

      <ConfirmModal
        open={confirmando}
        onClose={() => !lanzar.isPending && setConfirmando(false)}
        onConfirm={activarYa}
        title="Activar ahora"
        message={`Se crea el presupuesto y se da por aceptado en nombre del cliente${e.modo === 'nuevo' ? '; se crea su cuenta con el correo indicado' : ''}. Se emite la factura del pago al aceptar${
          e.condiciones.recurringStart === 'manual'
            ? '; las cuotas y los servicios esperan a que los inicies desde la ficha'
            : e.condiciones.recurringStart === 'on_payment'
              ? ', empiezan las cuotas y se activan los servicios ahora, sin esperar al cobro'
              : ', empiezan las cuotas y se activan los servicios'
        }. No se envía el presupuesto por correo.`}
        confirmLabel="Activar ahora"
        confirmVariant="primary"
        loading={lanzar.isPending}
      >
        {activaciones.length > 0 && e.condiciones.recurringStart !== 'manual' && (
          <ul className="mt-3 flex flex-col gap-1 rounded-lg border border-line bg-surface2/60 px-3 py-2 text-xs text-sub">
            {activaciones.map((a) => (
              <li key={a.productId}>{a.texto}</li>
            ))}
          </ul>
        )}
        <div className="mt-4 flex flex-col gap-3">
          <Field label="Aceptado por" hint="Persona que ha confirmado la aceptación. Consta en el registro de la aceptación.">
            <input className="input" maxLength={120} value={aceptadoPor} onChange={(ev) => setAceptadoPor(ev.target.value)} placeholder={e.modo === 'nuevo' ? e.cliente.contactName || e.cliente.name : cuenta?.contact_name || cuenta?.name || ''} />
          </Field>
          <Field label="Nota" hint="Opcional. Fecha y medio de la aceptación.">
            <textarea className="input min-h-14" maxLength={2000} value={nota} onChange={(ev) => setNota(ev.target.value)} />
          </Field>
        </div>
      </ConfirmModal>
    </div>
  );
}
