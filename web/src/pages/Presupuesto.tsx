import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Ban,
  Building2,
  CheckCircle2,
  Copy,
  Download,
  FileSignature,
  Landmark,
  Link2,
  MessageSquare,
  Pencil,
  Receipt,
  Repeat,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { countryName } from '../countries';
import { Button, Chip, ConfirmModal, CopyButton, ErrorState, Field, Modal, Skeleton, StatusBadge, Toggle, useToast } from '../components/ui';
import { TotalesPresupuesto } from '../components/negocio/TotalesPresupuesto';
import { ActivacionPresupuesto, jobsQueryKey } from '../components/negocio/ActivacionPresupuesto';
import { RecomendacionPresupuesto } from '../components/negocio/Recomendaciones';
import type { LanzamientoNavState } from './Lanzar';
import {
  ACCEPT_VIA_LABEL,
  PERIOD_LABEL,
  QUOTE_ACTOR_LABEL,
  QUOTE_EVENT_LABEL,
  QUOTE_STATUS_LABEL,
  QUOTE_STATUS_TONE,
  QuoteAdmin,
  QuoteDetailResponse,
  QuoteEvent,
  QuotePreviewResponse,
  QuoteSendResponse,
  QuoteSettings,
  diasHasta,
  dinero,
  fecha,
  fechaHora,
  inicioServicios,
  numero,
} from '../negocio';
import { BillingProfileResponse } from '../types';
import { copyToClipboard, cx, timeAgo } from '../utils';

const ABIERTO: QuoteAdmin['status'][] = ['sent', 'changes_requested'];
const CANCELABLE: QuoteAdmin['status'][] = ['draft', 'sent', 'changes_requested', 'expired', 'rejected'];
const ENVIABLE: QuoteAdmin['status'][] = ['draft', 'sent', 'changes_requested', 'expired', 'rejected'];

/** Último mensaje del cliente pidiendo cambios (el evento lleva el texto). */
function ultimoComentario(events: QuoteEvent[]): QuoteEvent | null {
  const c = [...events].filter((e) => (e.type === 'comment' || e.type === 'changes_requested') && e.message).sort((a, b) => b.ts - a.ts);
  return c[0] ?? null;
}

function Dato({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-subtle">{label}</dt>
      <dd className="mt-0.5 break-words text-sm text-txt">{children || <span className="text-subtle">—</span>}</dd>
    </div>
  );
}

export default function PresupuestoPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();

  const q = useQuery({ queryKey: ['quote', id], queryFn: () => api.get<QuoteDetailResponse>(`/quotes/${id}`), enabled: !!id });
  const perfil = useQuery({ queryKey: ['billing-profile'], queryFn: () => api.get<BillingProfileResponse>('/billing/profile'), staleTime: 60_000 });
  const quote = q.data?.quote;
  // Importes por línea: también los da el servidor.
  const preview = useQuery({
    queryKey: ['quote-preview', id, quote?.updatedAt],
    queryFn: () =>
      api.post<QuotePreviewResponse>('/quotes/preview', { lines: quote!.lines, discountPct: quote!.discountPct, depositPct: quote!.depositPct }),
    enabled: !!quote && quote.lines.length > 0,
    staleTime: Infinity,
  });

  const [enviando, setEnviando] = useState(false);
  const [resultadoEnvio, setResultadoEnvio] = useState<QuoteSendResponse | null>(null);
  const [aceptando, setAceptando] = useState(false);
  const [cancelando, setCancelando] = useState(false);
  const [borrando, setBorrando] = useState(false);
  const [cobrando, setCobrando] = useState(false);
  // Lo que devolvió «Lanzar cliente» (avisos, cuenta creada): se enseña una vez al llegar.
  const location = useLocation();
  const [lanzamiento, setLanzamiento] = useState<LanzamientoNavState['lanzamiento'] | null>(
    () => (location.state as LanzamientoNavState | null)?.lanzamiento ?? null,
  );

  const refrescar = () => {
    queryClient.invalidateQueries({ queryKey: ['quote', id] });
    queryClient.invalidateQueries({ queryKey: ['quotes'] });
  };
  const onError = (err: Error) => toast(err.message, 'err');

  const duplicar = useMutation({
    mutationFn: () => api.post<{ quote: QuoteAdmin }>(`/quotes/${id}/duplicate`),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ['quotes'] });
      toast(`Copia creada como ${r.quote.number}`, 'ok');
      navigate(`/quotes/${r.quote.id}/edit`);
    },
    onError,
  });
  const cancelar = useMutation({
    mutationFn: () => api.post(`/quotes/${id}/cancel`),
    onSuccess: () => {
      setCancelando(false);
      toast('Presupuesto cancelado', 'ok');
      refrescar();
    },
    onError,
  });
  const borrar = useMutation({
    mutationFn: () => api.del(`/quotes/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['quotes'] });
      toast('Borrador eliminado', 'ok');
      navigate('/quotes');
    },
    onError,
  });
  const cobrar = useMutation({
    mutationFn: () => api.post(`/quotes/${id}/paid`),
    onSuccess: () => {
      setCobrando(false);
      toast(quote?.awaitingPayment ? 'Cobro registrado: servicios y cuotas en marcha' : 'Cobro registrado', 'ok');
      refrescar();
      queryClient.invalidateQueries({ queryKey: jobsQueryKey(id ?? '') });
      queryClient.invalidateQueries({ queryKey: ['accounting-invoices'] });
    },
    onError,
  });
  const facturaResto = useMutation({
    mutationFn: () => api.post(`/quotes/${id}/balance-invoice`),
    onSuccess: () => {
      toast('Borrador de la factura del resto creado', 'ok');
      refrescar();
    },
    onError,
  });
  const iniciarCuotas = useMutation({
    mutationFn: () => api.post<{ activated: boolean }>(`/quotes/${id}/activate-recurring`),
    onSuccess: (r) => {
      toast(r.activated ? 'Servicios y cuotas iniciados' : 'Ya estaban iniciados', 'ok');
      refrescar();
      queryClient.invalidateQueries({ queryKey: jobsQueryKey(id ?? '') });
    },
    onError,
  });

  if (q.isLoading) {
    return (
      <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10" aria-busy>
        <Skeleton className="h-8 w-72" />
        <Skeleton className="mt-6 h-28 w-full" />
        <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
          <Skeleton className="h-80 w-full" />
          <Skeleton className="h-80 w-full" />
        </div>
      </div>
    );
  }
  if (q.isError || !q.data || !quote) {
    return (
      <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
        <Link to="/quotes" className="mb-4 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-txt">
          <ArrowLeft size={13} /> Presupuestos
        </Link>
        <div className="card">
          <ErrorState title="No se ha podido cargar el presupuesto" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
        </div>
      </div>
    );
  }

  const { events, versions, url } = q.data;
  const s = quote.status;
  const nuncaEnviado = !quote.sentAt;
  const editable = s !== 'accepted' && s !== 'cancelled';
  const comentario = s === 'changes_requested' ? ultimoComentario(events) : null;
  const hayCuotas = quote.totals.monthly.totalCents > 0 || quote.totals.yearly.totalCents > 0;
  // Un presupuesto sin cuotas pero con servicios que activar también se «inicia».
  const hayServicios = (quote.provisionPlan?.length ?? 0) > 0 || !!quote.planId;
  const cuentaUrl = quote.workspaceId ? `/workspaces/${quote.workspaceId}?tab=facturacion` : null;
  const etiquetaEnviar = nuncaEnviado ? 'Enviar al cliente' : s === 'expired' || s === 'rejected' ? 'Reenviar con nueva validez' : 'Reenviar';

  const copiarEnlace = () => {
    if (!url) return;
    void copyToClipboard(url).then((ok) => toast(ok ? 'Enlace copiado' : 'No se ha podido copiar al portapapeles', ok ? 'ok' : 'err'));
  };

  // ---------- Siguiente paso: lo que toca hacer ahora, en una frase y un botón ----------
  let paso: { texto: React.ReactNode; tono: 'info' | 'warn' | 'ok' | 'neutral'; accion?: React.ReactNode } = { texto: '', tono: 'neutral' };
  if (s === 'draft' && nuncaEnviado) {
    paso = {
      tono: 'info',
      texto: quote.email ? 'Borrador listo. Revísalo y envíalo al cliente.' : 'Borrador. Añade el correo electrónico del cliente para poder enviarlo.',
      accion: quote.email ? (
        <Button onClick={() => setEnviando(true)}>
          <Send size={14} /> Enviar al cliente
        </Button>
      ) : (
        <Button onClick={() => navigate(`/quotes/${quote.id}/edit`)}>
          <Pencil size={14} /> Editar
        </Button>
      ),
    };
  } else if (s === 'sent' || (s === 'draft' && !nuncaEnviado)) {
    const dias = quote.validUntil != null ? diasHasta(quote.validUntil) : null;
    paso = {
      tono: 'info',
      texto: (
        <>
          Esperando respuesta del cliente.{' '}
          {quote.viewedAt ? `Visto ${timeAgo(quote.viewedAt)}.` : 'Todavía sin abrir.'}
          {dias != null && dias >= 0 && ` Caduca ${dias === 0 ? 'hoy' : dias === 1 ? 'mañana' : `en ${dias} días`}.`}
        </>
      ),
      accion: url ? (
        <Button variant="secondary" onClick={copiarEnlace}>
          <Copy size={14} /> Copiar enlace
        </Button>
      ) : undefined,
    };
  } else if (s === 'changes_requested') {
    paso = {
      tono: 'warn',
      texto: 'El cliente ha solicitado cambios. Edita el presupuesto y reenvíalo: el cliente verá la versión nueva en el mismo enlace.',
      accion: (
        <Button onClick={() => navigate(`/quotes/${quote.id}/edit`)}>
          <Pencil size={14} /> Editar
        </Button>
      ),
    };
  } else if (s === 'accepted') {
    paso = quote.paidAt
      ? { tono: 'ok', texto: `Aceptado y cobrado el ${fecha(quote.paidAt)}.` }
      : quote.totals.dueOnAccept.totalCents > 0
        ? {
            tono: 'ok',
            texto: `Aceptado. Pendiente de cobrar ${dinero(quote.totals.dueOnAccept.totalCents, quote.currency)}.${
              quote.awaitingPayment ? ' Los servicios y las cuotas empiezan al registrar el cobro.' : ''
            }`,
            accion: (
              <Button onClick={() => setCobrando(true)}>
                <CheckCircle2 size={14} /> Registrar cobro
              </Button>
            ),
          }
        : { tono: 'ok', texto: 'Aceptado. No hay pago único que cobrar al aceptar.' };
  } else if (s === 'rejected') {
    paso = { tono: 'neutral', texto: 'El cliente ha rechazado el presupuesto. Puedes editarlo y enviarlo de nuevo con otra validez.' };
  } else if (s === 'expired') {
    paso = { tono: 'warn', texto: 'Ha caducado sin respuesta. Puedes reenviarlo con una validez nueva.' };
  } else if (s === 'cancelled') {
    paso = { tono: 'neutral', texto: 'Cancelado. El enlace ya no muestra el presupuesto al cliente.' };
  }

  const lineas = preview.data?.lines;
  const importeDe = (lineId: string, i: number) => lineas?.find((l) => l.id === lineId)?.amountCents ?? lineas?.[i]?.amountCents ?? null;
  const p = perfil.data?.profile;
  const titular = p?.accountHolder?.trim() || p?.companyName || '';

  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      <Link to="/quotes" className="mb-4 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-txt max-sm:py-2">
        <ArrowLeft size={13} /> Presupuestos
      </Link>

      <header className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-subtle">{quote.number}</span>
            <StatusBadge pill tone={QUOTE_STATUS_TONE[s]} label={QUOTE_STATUS_LABEL[s]} />
            {quote.sentAt && <span className="text-xs text-subtle">Versión {quote.version}</span>}
          </p>
          <h1 className="mt-1.5 break-words text-2xl font-semibold">{quote.title}</h1>
          <p className="mt-1 text-sm text-sub">
            {quote.customerName}
            {quote.workspaceId && (
              <>
                {' · '}
                <Link to={`/workspaces/${quote.workspaceId}`} className="text-acc-soft hover:underline">
                  <Building2 size={12} aria-hidden className="mb-0.5 mr-1 inline" />
                  {quote.workspaceName ?? 'Ver cuenta'}
                </Link>
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {editable && (
            <Button variant="secondary" size="sm" onClick={() => navigate(`/quotes/${quote.id}/edit`)}>
              <Pencil size={13} /> Editar
            </Button>
          )}
          <a
            href={`/api/quotes/${quote.id}/pdf`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface2 px-2.5 text-xs font-medium text-txt hover:border-line2 hover:bg-surface3"
          >
            <Download size={13} /> PDF
          </a>
          <Button variant="secondary" size="sm" onClick={() => duplicar.mutate()} loading={duplicar.isPending}>
            <Copy size={13} /> Duplicar
          </Button>
        </div>
      </header>

      {lanzamiento && (
        <AvisoLanzamiento
          datos={lanzamiento}
          onCerrar={() => {
            setLanzamiento(null);
            navigate(location.pathname, { replace: true, state: null });
          }}
        />
      )}

      {quote.dirty && quote.sentAt && editable && (
        <div role="status" className="mb-4 flex flex-col gap-3 rounded-xl border border-warn/30 bg-warn/[.08] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-start gap-2 text-sm text-txt">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
            <span>Hay cambios sin enviar: el cliente sigue viendo la versión {quote.version}.</span>
          </p>
          <Button size="sm" onClick={() => setEnviando(true)} className="shrink-0">
            <Send size={13} /> Reenviar
          </Button>
        </div>
      )}

      {/* Siguiente paso */}
      <section
        className={cx(
          'card mb-5 flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between',
          paso.tono === 'warn' && 'border-warn/40',
          paso.tono === 'ok' && 'border-ok/40',
        )}
      >
        <div className="min-w-0">
          <p className="eyebrow text-subtle">Siguiente paso</p>
          <p className="mt-1 text-sm text-txt">{paso.texto}</p>
          {comentario && (
            <blockquote className="mt-2 flex gap-2 rounded-lg border border-line bg-surface2/60 px-3 py-2 text-sm text-sub">
              <MessageSquare size={14} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              <span className="whitespace-pre-wrap break-words">
                {comentario.message}
                <span className="mt-1 block text-xs text-subtle">{fechaHora(comentario.ts)}</span>
              </span>
            </blockquote>
          )}
          {s === 'rejected' && quote.rejectReason && (
            <p className="mt-2 rounded-lg border border-line bg-surface2/60 px-3 py-2 text-sm text-sub">Motivo: {quote.rejectReason}</p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {paso.accion}
          {ENVIABLE.includes(s) && !(s === 'draft' && nuncaEnviado) && (
            <Button variant={s === 'sent' ? 'secondary' : 'primary'} onClick={() => setEnviando(true)}>
              <Send size={14} /> {etiquetaEnviar}
            </Button>
          )}
        </div>
      </section>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-start">
        <div className="flex min-w-0 flex-col gap-5">
          <ActivacionPresupuesto quote={quote} />

          {s === 'accepted' && (
            <Aceptado
              quote={quote}
              iban={p?.iban ?? ''}
              bic={p?.bic ?? ''}
              banco={p?.bankName ?? ''}
              titular={titular}
              cuentaUrl={cuentaUrl}
              onCobrar={() => setCobrando(true)}
              onResto={() => facturaResto.mutate()}
              restoPending={facturaResto.isPending}
              onCuotas={() => iniciarCuotas.mutate()}
              cuotasPending={iniciarCuotas.isPending}
              hayCuotas={hayCuotas}
              hayServicios={hayServicios}
            />
          )}

          <section className="card overflow-hidden">
            <div className="border-b border-line px-4 py-3">
              <h2 className="text-base font-semibold">Contenido</h2>
            </div>
            {quote.intro && <p className="whitespace-pre-wrap border-b border-line px-4 py-3 text-sm text-sub">{quote.intro}</p>}
            {quote.lines.length === 0 ? (
              <p className="px-4 py-8 text-center text-xs text-subtle">El presupuesto no tiene líneas.</p>
            ) : (
              <ol className="divide-y divide-line">
                {quote.lines.map((l, i) => {
                  const importe = importeDe(l.id, i);
                  return (
                    <li key={l.id} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-start sm:gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-txt">{l.label}</p>
                        {l.description && <p className="mt-0.5 whitespace-pre-wrap text-xs text-sub">{l.description}</p>}
                        {l.condition && <p className="mt-0.5 text-xs text-sub">{l.condition}</p>}
                        <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-subtle tnum">
                          <span>
                            {numero(l.qty)} × {dinero(l.unitCents, quote.currency)}
                          </span>
                          <span>IVA {numero(l.taxRate)} %</span>
                          <span>{PERIOD_LABEL[l.period]}</span>
                        </p>
                      </div>
                      <span className="shrink-0 text-sm font-semibold tnum sm:text-right">
                        {importe != null ? dinero(importe, quote.currency) : preview.isLoading ? '…' : '—'}
                        {l.period !== 'once' && <span className="text-xs font-normal text-subtle">{l.period === 'monthly' ? ' /mes' : ' /año'}</span>}
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
            <div className="border-t border-line px-4 py-4 sm:ml-auto sm:max-w-sm">
              {quote.discountPct > 0 && <p className="mb-2 text-xs text-sub">Descuento del {numero(quote.discountPct)} % aplicado a todas las líneas.</p>}
              {!!quote.descuentoRecomendacionCents && (
                <p className="mb-2 text-xs text-sub">Descuento por recomendación: −{dinero(quote.descuentoRecomendacionCents, quote.currency)}, ya restado.</p>
              )}
              <TotalesPresupuesto totals={quote.totals} currency={quote.currency} depositPct={quote.depositPct} />
            </div>
            {quote.terms && (
              <div className="border-t border-line px-4 py-3">
                <p className="eyebrow mb-1 text-subtle">Condiciones</p>
                <p className="whitespace-pre-wrap text-xs leading-5 text-sub">{quote.terms}</p>
              </div>
            )}
          </section>

          <section className="card p-4">
            <h2 className="mb-3 text-base font-semibold">Cliente</h2>
            <dl className="grid gap-3 sm:grid-cols-2">
              <Dato label="Empresa o persona">{quote.customerName}</Dato>
              <Dato label="Persona de contacto">{quote.contactName}</Dato>
              <Dato label="Correo electrónico">{quote.email}</Dato>
              <Dato label="Teléfono">{quote.phone}</Dato>
              <Dato label="NIF / CIF">{quote.taxId}</Dato>
              <Dato label="País">{quote.country ? countryName(quote.country) : ''}</Dato>
              <div className="sm:col-span-2">
                <Dato label="Domicilio fiscal">{quote.address}</Dato>
              </div>
            </dl>
            {quote.requestId && (
              <p className="mt-3 text-xs text-subtle">
                Procede de una{' '}
                <Link to={`/requests?id=${quote.requestId}`} className="text-acc-soft hover:underline">
                  solicitud recibida
                </Link>
                .
              </p>
            )}
          </section>

          {quote.notesInternal && (
            <section className="card p-4">
              <h2 className="text-base font-semibold">Nota interna</h2>
              <p className="mt-2 whitespace-pre-wrap text-sm text-sub">{quote.notesInternal}</p>
            </section>
          )}
        </div>

        <aside className="flex min-w-0 flex-col gap-5">
          <section className="card p-4">
            <h2 className="mb-3 text-base font-semibold">Datos del envío</h2>
            <dl className="grid gap-3">
              <Dato label="Válido hasta">{quote.validUntil != null ? fecha(quote.validUntil) : 'Sin fecha'}</Dato>
              <Dato label="Enviado">{quote.sentAt ? fechaHora(quote.sentAt) : 'Todavía no'}</Dato>
              <Dato label="Visto por el cliente">{quote.viewedAt ? fechaHora(quote.viewedAt) : 'Todavía no'}</Dato>
              <Dato label="Se cobra al aceptar">{`${numero(quote.depositPct)} % del pago único`}</Dato>
              <Dato label="Inicio de cuotas y servicios">{inicioServicios(quote.recurringStart).label}</Dato>
            </dl>
            {url && quote.sentAt && (
              <div className="mt-4">
                <p className="text-xs text-subtle">Enlace del cliente</p>
                <div className="mt-1 flex items-center gap-1 rounded-lg border border-line bg-surface2/60 pl-2.5">
                  <Link2 size={12} className="shrink-0 text-subtle" aria-hidden />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-sub" title={url}>
                    {url}
                  </span>
                  <CopyButton value={url} title="Copiar enlace" />
                </div>
              </div>
            )}
            {!url && quote.sentAt && (
              <p className="mt-4 text-xs leading-5 text-warn">
                Sin enlace público: configura la URL pública en{' '}
                <Link to="/client-area" className="underline">
                  Área de clientes
                </Link>
                .
              </p>
            )}
          </section>

          <RecomendacionPresupuesto quoteId={quote.id} aceptado={s === 'accepted'} />

          <section className="card p-4">
            <h2 className="mb-3 text-base font-semibold">Más acciones</h2>
            <div className="flex flex-col gap-2">
              {ABIERTO.includes(s) && (
                <Button variant="secondary" onClick={() => setAceptando(true)} className="justify-start">
                  <FileSignature size={14} /> Registrar aceptación
                </Button>
              )}
              {CANCELABLE.includes(s) && (
                <Button variant="secondary" onClick={() => setCancelando(true)} className="justify-start">
                  <Ban size={14} /> Cancelar presupuesto
                </Button>
              )}
              {s === 'draft' && nuncaEnviado && (
                <Button variant="danger" onClick={() => setBorrando(true)} className="justify-start">
                  <Trash2 size={14} /> Eliminar borrador
                </Button>
              )}
              {!ABIERTO.includes(s) && !CANCELABLE.includes(s) && <p className="text-xs text-subtle">No hay más acciones para este estado.</p>}
            </div>
          </section>

          <Historial events={events} versions={versions} />
        </aside>
      </div>

      <EnviarModal
        open={enviando}
        quote={quote}
        smtp={perfil.data?.smtp.configured ?? false}
        reenvio={!nuncaEnviado}
        onClose={() => setEnviando(false)}
        onSent={(r) => {
          setEnviando(false);
          refrescar();
          if (r.emailed) toast(`Presupuesto enviado a ${quote.email}`, 'ok');
          setResultadoEnvio(r.emailed ? null : r);
        }}
      />

      <Modal open={!!resultadoEnvio} onClose={() => setResultadoEnvio(null)} title="Presupuesto marcado como enviado">
        {resultadoEnvio && (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-sub">
              {resultadoEnvio.emailError
                ? `No se ha enviado el correo: ${resultadoEnvio.emailError}`
                : 'No se ha enviado ningún correo.'}{' '}
              Copia el enlace y envíaselo al cliente por otra vía.
            </p>
            {resultadoEnvio.url ? (
              <div className="flex items-center gap-1 rounded-lg border border-line bg-surface2/60 pl-3">
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-txt">{resultadoEnvio.url}</span>
                <CopyButton value={resultadoEnvio.url} title="Copiar enlace" />
              </div>
            ) : (
              <p className="text-xs text-warn">
                No hay enlace público porque falta la URL pública del Área de clientes.{' '}
                <Link to="/client-area" className="underline">
                  Configurarla
                </Link>
              </p>
            )}
            <div className="mt-2 flex justify-end">
              <Button onClick={() => setResultadoEnvio(null)}>Aceptar</Button>
            </div>
          </div>
        )}
      </Modal>

      <AceptarModal
        open={aceptando}
        quote={quote}
        onClose={() => setAceptando(false)}
        onDone={() => {
          setAceptando(false);
          refrescar();
          toast('Aceptación registrada', 'ok');
        }}
      />

      <ConfirmModal
        open={cancelando}
        onClose={() => setCancelando(false)}
        onConfirm={() => cancelar.mutate()}
        title="Cancelar presupuesto"
        message={`El presupuesto ${quote.number} pasará a cancelado y el cliente ya no podrá verlo ni aceptarlo. No se puede deshacer; si lo necesitas de nuevo, tendrás que duplicarlo.`}
        confirmLabel="Cancelar presupuesto"
        loading={cancelar.isPending}
      />
      <ConfirmModal
        open={borrando}
        onClose={() => setBorrando(false)}
        onConfirm={() => borrar.mutate()}
        title="Eliminar borrador"
        message={`Se eliminará el borrador ${quote.number}. Nunca se ha enviado al cliente.`}
        loading={borrar.isPending}
      />
      <ConfirmModal
        open={cobrando}
        onClose={() => setCobrando(false)}
        onConfirm={() => cobrar.mutate()}
        title="Registrar cobro"
        message={`Se registrará el cobro de ${dinero(quote.totals.dueOnAccept.totalCents, quote.currency)} del presupuesto ${quote.number}. Si su factura ya está emitida, pasará a pagada, que es un estado definitivo.${
          quote.awaitingPayment ? ' Con el cobro empiezan las cuotas y se activan los servicios.' : ''
        }`}
        confirmLabel="Registrar cobro"
        confirmVariant="primary"
        loading={cobrar.isPending}
      />
    </div>
  );
}

// ---------- Aceptado: evidencia, pago, facturas y cuotas ----------

function Aceptado({
  quote,
  iban,
  bic,
  banco,
  titular,
  cuentaUrl,
  onCobrar,
  onResto,
  restoPending,
  onCuotas,
  cuotasPending,
  hayCuotas,
  hayServicios,
}: {
  quote: QuoteAdmin;
  iban: string;
  bic: string;
  banco: string;
  titular: string;
  cuentaUrl: string | null;
  onCobrar: () => void;
  onResto: () => void;
  restoPending: boolean;
  onCuotas: () => void;
  cuotasPending: boolean;
  hayCuotas: boolean;
  hayServicios: boolean;
}) {
  const a = quote.acceptance;
  const debe = quote.totals.dueOnAccept.totalCents;
  return (
    <>
      <section className="card p-4">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <FileSignature size={15} className="text-ok" aria-hidden /> Aceptación
        </h2>
        {a ? (
          <dl className="mt-3 grid gap-3 sm:grid-cols-2">
            <Dato label="Aceptado por">{a.name}</Dato>
            <Dato label="NIF / CIF">{a.taxId}</Dato>
            <Dato label="Fecha">{fechaHora(a.at)}</Dato>
            <Dato label="Vía">{ACCEPT_VIA_LABEL[a.via] ?? a.via}</Dato>
            <Dato label="Versión aceptada">{`Versión ${a.version}`}</Dato>
            <Dato label="Dirección IP">{a.ip ? <span className="font-mono text-xs">{a.ip}</span> : ''}</Dato>
            <Dato label="Nota sobre recomendaciones">{a.offersNotice ? `Mostrada (versión ${a.offersNotice})` : 'No mostrada'}</Dato>
            {a.ua && (
              <div className="sm:col-span-2">
                <Dato label="Navegador">
                  <span className="break-words text-xs text-sub">{a.ua}</span>
                </Dato>
              </div>
            )}
            <div className="sm:col-span-2">
              <Dato label="Huella SHA-256 del contenido aceptado">
                <span className="flex items-center gap-1">
                  <span className="min-w-0 break-all font-mono text-xs text-sub">{a.hash}</span>
                  <CopyButton value={a.hash} title="Copiar huella" />
                </span>
              </Dato>
            </div>
          </dl>
        ) : (
          <p className="mt-2 text-xs text-subtle">No hay datos de la aceptación.</p>
        )}
      </section>

      <section className="card p-4">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <Landmark size={15} className="text-info" aria-hidden /> Cobro al aceptar
        </h2>
        {debe === 0 ? (
          <p className="mt-2 text-sm text-sub">No hay pago único que cobrar al aceptar.</p>
        ) : (
          <>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <p className="text-2xl font-semibold tnum">{dinero(debe, quote.currency)}</p>
              {quote.paidAt ? (
                <StatusBadge pill tone="ok" label={`Cobrado el ${fecha(quote.paidAt)}`} />
              ) : (
                <Button onClick={onCobrar}>
                  <CheckCircle2 size={14} /> Registrar cobro
                </Button>
              )}
            </div>
            {quote.transferNotifiedAt && !quote.paidAt && (
              <p className="mt-2">
                <Chip tone="info" dot>
                  El cliente notificó la transferencia el {fecha(quote.transferNotifiedAt)}
                </Chip>
              </p>
            )}
            <p className="mt-4 text-xs text-subtle">Instrucciones de pago que ve el cliente</p>
            {iban ? (
              <dl className="mt-2 grid gap-3 rounded-lg border border-line bg-surface2/40 p-3 sm:grid-cols-2">
                <Dato label="IBAN">
                  <span className="font-mono text-xs">{iban}</span>
                </Dato>
                <Dato label="Titular">{titular}</Dato>
                {bic && <Dato label="BIC / SWIFT">{bic}</Dato>}
                {banco && <Dato label="Banco">{banco}</Dato>}
                <Dato label="Concepto">{quote.number.normalize('NFD').replace(/[^A-Za-z0-9]/g, '').toUpperCase()}</Dato>
              </dl>
            ) : (
              <p className="mt-2 flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs leading-5 text-txt">
                <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" aria-hidden />
                <span>
                  Falta el IBAN en el perfil fiscal: el cliente verá que le enviarás los datos de pago.{' '}
                  <Link to="/accounting?tab=ajustes#banco" className="text-acc-soft underline">
                    Añadirlo en Contabilidad
                  </Link>
                </span>
              </p>
            )}
          </>
        )}
      </section>

      <section className="card p-4">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <Receipt size={15} className="text-acc-soft" aria-hidden /> Facturas y cuotas
        </h2>
        <div className="mt-3 flex flex-col divide-y divide-line">
          <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0">
            <div className="min-w-0">
              <p className="text-sm">{quote.depositPct < 100 ? `Factura del anticipo (${numero(quote.depositPct)} %)` : 'Factura del pago único'}</p>
              <p className="text-xs text-subtle">{quote.depositInvoiceId ? 'Creada al aceptar.' : 'No se ha creado factura desde Skyway.'}</p>
            </div>
            {quote.depositInvoiceId && cuentaUrl && (
              <Link to={cuentaUrl} className="text-xs font-medium text-acc-soft hover:underline">
                Ver facturas de la cuenta
              </Link>
            )}
          </div>
          {quote.depositPct < 100 && quote.totals.once.totalCents > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div className="min-w-0">
                <p className="text-sm">Factura del resto</p>
                <p className="text-xs text-subtle">
                  {quote.balanceInvoiceId ? 'Borrador creado: revísalo y emítelo en la cuenta.' : 'Incluye las líneas completas y descuenta el anticipo.'}
                </p>
              </div>
              {quote.balanceInvoiceId ? (
                cuentaUrl && (
                  <Link to={cuentaUrl} className="text-xs font-medium text-acc-soft hover:underline">
                    Ver facturas de la cuenta
                  </Link>
                )
              ) : (
                <Button size="sm" variant="secondary" onClick={onResto} loading={restoPending}>
                  Crear factura del resto
                </Button>
              )}
            </div>
          )}
          {(hayCuotas || hayServicios) && (
            <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 last:pb-0">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-sm">
                  <Repeat size={13} className="text-subtle" aria-hidden /> {hayCuotas && hayServicios ? 'Servicios y cuotas' : hayCuotas ? 'Cuotas mensuales y anuales' : 'Servicios contratados'}
                </p>
                <p className="text-xs text-subtle">
                  {quote.recurringActivatedAt
                    ? `Iniciadas el ${fecha(quote.recurringActivatedAt)}.`
                    : quote.recurringStart === 'manual'
                      ? 'Pendientes: empiezan cuando las inicies.'
                      : quote.recurringStart === 'on_payment'
                        ? quote.paidAt
                          ? 'Cobro registrado, pero no se han podido iniciar. Revisa el historial e inícialas aquí.'
                          : 'Pendientes del cobro: empiezan al registrar el pago.'
                        : 'Se inician al aceptar.'}
                </p>
              </div>
              {!quote.recurringActivatedAt && quote.recurringStart !== 'on_accept' ? (
                <Button size="sm" variant={quote.recurringStart === 'on_payment' && !quote.paidAt ? 'secondary' : 'primary'} onClick={onCuotas} loading={cuotasPending}>
                  {quote.recurringStart === 'on_payment' && !quote.paidAt
                    ? 'Iniciar sin esperar al cobro'
                    : hayServicios
                      ? 'Iniciar servicios y cuotas'
                      : 'Iniciar cuotas'}
                </Button>
              ) : (
                cuentaUrl && (
                  <Link to={cuentaUrl} className="text-xs font-medium text-acc-soft hover:underline">
                    Ver servicios contratados
                  </Link>
                )
              )}
            </div>
          )}
        </div>
      </section>
    </>
  );
}

// ---------- Línea de tiempo ----------

function Historial({ events, versions }: { events: QuoteEvent[]; versions: { version: number; sentAt: number }[] }) {
  const orden = [...events].sort((a, b) => b.ts - a.ts);
  return (
    <section className="card p-4">
      <h2 className="mb-3 text-base font-semibold">Historial</h2>
      {versions.length > 0 && (
        <div className="mb-4 flex flex-wrap gap-1.5">
          {[...versions]
            .sort((a, b) => b.version - a.version)
            .map((v) => (
              <Chip key={v.version} size="sm" title={`Enviada ${fechaHora(v.sentAt)}`}>
                v{v.version} · {fecha(v.sentAt)}
              </Chip>
            ))}
        </div>
      )}
      {orden.length === 0 ? (
        <p className="text-xs text-subtle">Todavía no hay actividad.</p>
      ) : (
        <ol className="relative flex flex-col gap-3 border-l border-line pl-4">
          {orden.map((e) => (
            <li key={e.id} className="relative">
              <span
                aria-hidden
                className={cx(
                  'absolute -left-[21px] top-1.5 h-2 w-2 rounded-full border-2 border-surface',
                  e.type === 'accepted' || e.type === 'paid' ? 'bg-ok' : e.type === 'rejected' || e.type === 'email_failed' ? 'bg-err' : e.type === 'comment' || e.type === 'changes_requested' ? 'bg-warn' : 'bg-subtle',
                )}
              />
              <p className="text-sm text-txt">
                {QUOTE_EVENT_LABEL[e.type] ?? e.type}
                {e.version != null && <span className="text-xs text-subtle"> · v{e.version}</span>}
              </p>
              {e.message && <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-sub">{e.message}</p>}
              <p className="mt-0.5 text-xs text-subtle">
                {fechaHora(e.ts)}
                {e.actor && ` · ${QUOTE_ACTOR_LABEL[e.actor] ?? e.actor}`}
              </p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// ---------- Diálogos ----------

function EnviarModal({
  open,
  quote,
  smtp,
  reenvio,
  onClose,
  onSent,
}: {
  open: boolean;
  quote: QuoteAdmin;
  smtp: boolean;
  reenvio: boolean;
  onClose: () => void;
  onSent: (r: QuoteSendResponse) => void;
}) {
  const settings = useQuery({ queryKey: ['quote-settings'], queryFn: () => api.get<QuoteSettings>('/quotes/settings'), staleTime: 60_000, enabled: open });
  const [sendEmail, setSendEmail] = useState(true);
  const [mensaje, setMensaje] = useState('');
  const [dias, setDias] = useState('');
  const diasDefecto = settings.data?.validDays ?? 30;
  const diasNum = dias.trim() === '' ? diasDefecto : Number(dias);
  const diasOk = Number.isInteger(diasNum) && diasNum >= 1 && diasNum <= 365;
  const sinCorreo = !quote.email;
  const correoActivo = sendEmail && smtp && !sinCorreo;

  const enviar = useMutation({
    mutationFn: () =>
      api.post<QuoteSendResponse>(`/quotes/${quote.id}/send`, {
        sendEmail: correoActivo,
        message: mensaje.trim() || undefined,
        validDays: diasNum,
      }),
    onSuccess: (r) => {
      setMensaje('');
      setDias('');
      onSent(r);
    },
  });

  return (
    <Modal open={open} onClose={onClose} title={reenvio ? 'Reenviar presupuesto' : 'Enviar presupuesto'} dirty={!!mensaje.trim()}>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-sub">
          {reenvio
            ? 'El cliente verá la versión nueva en el mismo enlace. Si el contenido no ha cambiado, se mantiene la misma versión.'
            : 'El presupuesto pasa a enviado y el cliente podrá verlo, aceptarlo o solicitar cambios desde su enlace.'}
        </p>

        <div className="flex items-start justify-between gap-3 rounded-lg border border-line bg-surface2/40 px-3 py-2.5">
          <div className="min-w-0">
            <p className="text-sm text-txt">Enviar por correo electrónico</p>
            <p className="mt-0.5 break-words text-xs text-subtle">
              {sinCorreo
                ? 'El presupuesto no tiene correo electrónico del cliente.'
                : !smtp
                  ? 'No hay servidor de correo configurado (Contabilidad → Correo saliente). Se marcará como enviado y podrás copiar el enlace.'
                  : `A ${quote.email}, con el enlace al presupuesto.`}
            </p>
          </div>
          <Toggle checked={correoActivo} onChange={setSendEmail} disabled={!smtp || sinCorreo} label="Enviar por correo electrónico" />
        </div>

        {correoActivo && (
          <Field label="Mensaje para el cliente" hint="Opcional. Se añade al correo, encima del enlace.">
            <textarea className="input min-h-20" maxLength={2000} value={mensaje} onChange={(e) => setMensaje(e.target.value)} />
          </Field>
        )}

        <Field
          label="Días de validez"
          hint={diasOk ? `Caducará el ${fecha(Date.now() + diasNum * 86_400_000)}.` : undefined}
          error={diasOk ? null : 'Entre 1 y 365 días'}
        >
          <input
            className="input tnum sm:w-32"
            inputMode="numeric"
            value={dias}
            placeholder={String(diasDefecto)}
            onChange={(e) => setDias(e.target.value)}
            aria-invalid={!diasOk}
          />
        </Field>

        {enviar.isError && (
          <p role="alert" className="text-sm text-err">
            {(enviar.error as Error).message}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => enviar.mutate()} loading={enviar.isPending} disabled={!diasOk}>
            <Send size={14} /> {correoActivo ? 'Enviar' : 'Marcar como enviado'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function AceptarModal({ open, quote, onClose, onDone }: { open: boolean; quote: QuoteAdmin; onClose: () => void; onDone: () => void }) {
  const [nombre, setNombre] = useState('');
  const [nota, setNota] = useState('');
  const aceptar = useMutation({
    mutationFn: () => api.post(`/quotes/${quote.id}/accept`, { name: nombre.trim() || undefined, note: nota.trim() || undefined }),
    onSuccess: () => {
      setNombre('');
      setNota('');
      onDone();
    },
  });
  return (
    <Modal open={open} onClose={onClose} title="Registrar aceptación" dirty={!!(nombre.trim() || nota.trim())}>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-sub">
          Para cuando el cliente acepta por otra vía (correo, teléfono, firma en papel). El efecto es el mismo que al aceptar desde su enlace: cuenta, factura y
          cuotas. Después el presupuesto ya no se puede modificar.
        </p>
        <Field label="Persona que acepta" hint="Opcional. Por ejemplo, la persona que confirmó la aceptación.">
          <input className="input" value={nombre} onChange={(e) => setNombre(e.target.value)} placeholder={quote.contactName || quote.customerName} />
        </Field>
        <Field label="Nota" hint="Opcional. Cómo y cuándo se aceptó.">
          <textarea className="input min-h-16" value={nota} onChange={(e) => setNota(e.target.value)} />
        </Field>
        {aceptar.isError && (
          <p role="alert" className="text-sm text-err">
            {(aceptar.error as Error).message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => aceptar.mutate()} loading={aceptar.isPending}>
            Registrar aceptación
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------- Resultado de «Lanzar cliente» ----------

function AvisoLanzamiento({ datos, onCerrar }: { datos: LanzamientoNavState['lanzamiento']; onCerrar: () => void }) {
  const hayAvisos = datos.warnings.length > 0;
  const frases: string[] = [];
  if (datos.mode === 'activate' && datos.accepted) {
    frases.push('Presupuesto aceptado en nombre del cliente.');
    if (datos.account?.created) frases.push(datos.account.accessEmailSent ? 'Se ha creado su cuenta y se le ha enviado el acceso.' : 'Se ha creado su cuenta; no se le ha podido enviar el acceso por correo.');
  } else if (datos.mode === 'send' && datos.sent) {
    frases.push('Presupuesto enviado al cliente.');
  }
  return (
    <div
      role="status"
      className={cx(
        'mb-4 flex items-start gap-3 rounded-xl border px-4 py-3',
        hayAvisos ? 'border-warn/30 bg-warn/[.08]' : 'border-ok/30 bg-ok/[.08]',
      )}
    >
      {hayAvisos ? <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden /> : <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-ok" aria-hidden />}
      <div className="min-w-0 flex-1 text-sm text-txt">
        {frases.length > 0 && <p>{frases.join(' ')}</p>}
        {datos.warnings.map((w, i) => (
          <p key={i} className={cx(frases.length > 0 || i > 0 ? 'mt-1' : '')}>
            {w}
          </p>
        ))}
        {hayAvisos && datos.url && (
          <div className="mt-2 flex items-center gap-1 rounded-lg border border-line bg-surface2/60 pl-3">
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-sub">{datos.url}</span>
            <CopyButton value={datos.url} title="Copiar enlace" />
          </div>
        )}
      </div>
      <button type="button" onClick={onCerrar} className="press -m-1 shrink-0 rounded-md p-1 text-subtle hover:bg-surface2 hover:text-txt" aria-label="Cerrar el aviso">
        <X size={14} />
      </button>
    </div>
  );
}
