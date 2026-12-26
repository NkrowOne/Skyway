import { useLayoutEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, KeyRound, MessageCircle, Send, X } from 'lucide-react';
import { api, listarProyectos } from '../api';
import { FilaFiltros } from '../components/listas';
import { Button, Chip, ConfirmModal, CopyButton, EditorBar, EmptyState, ErrorState, Field, PageHeader, Segmented, Skeleton, StatusBadge, Toggle, useToast } from '../components/ui';
import { useMediaQuery } from '../hooks';
import type { Project } from '../types';
import { cx, timeAgo } from '../utils';

// ---------- tipos de la API (`/api/whatsapp/*`) ----------

type EstadoConversacion = 'bot' | 'persona' | 'cerrada';

interface Conversacion {
  id: string;
  numero: string;
  nombrePerfil: string | null;
  estado: EstadoConversacion;
  motivo: string | null;
  avisosWhatsapp: boolean;
  cuenta: { id: string; codigo: string; nombre: string } | null;
  /** Sin cuenta: el negocio con propuesta que escribe. */
  negocio?: string | null;
  ultimoMensaje: number | null;
  ultimoDelCliente: number | null;
  derivadaEl: number | null;
  enVentana: boolean;
  salidasSinConfirmar?: number;
}

interface Mensaje {
  id: string;
  direccion: 'in' | 'out';
  autor: string;
  tipo: string;
  texto: string;
  fecha: number;
}

interface Ajustes {
  activo: boolean;
  numeroPublico: string;
  numeroPublicoLegible: string;
  phoneNumberId: string;
  wabaId: string;
  graphVersion: string;
  serviceId: string;
  servicio: { id: string; name: string; projectId: string } | null;
  adminNumber: string;
  dondominioUmbralCents: number;
  silencio: { desde: string; hasta: string };
  topeIaDiario: number;
  topeIaPorNumero: number;
  topeAccionesDiario: number;
  correoCambios: string;
  verifyToken: string;
  webhookUrl: string | null;
  hasToken: boolean;
  hasAppSecret: boolean;
  hasPin: boolean;
  clave: { id: string; prefix: string; createdAt: number; expiresAt: number; lastUsedAt: number | null } | null;
}

interface Variables {
  servicio: boolean;
  escritas: string[];
  manuales: string[];
  desplegado: boolean;
}

interface PuntoMeta {
  id: string;
  titulo: string;
  estado: 'bien' | 'falta' | 'aviso';
  detalle: string;
}

const PUNTO_LABEL: Record<PuntoMeta['estado'], string> = { bien: 'Correcto', falta: 'Falta', aviso: 'Revisar' };
const PUNTO_TONE: Record<PuntoMeta['estado'], 'ok' | 'err' | 'warn'> = { bien: 'ok', falta: 'err', aviso: 'warn' };

const ESTADO_LABEL: Record<EstadoConversacion, string> = { bot: 'Automática', persona: 'Solicita una persona', cerrada: 'Cerrada' };
const ESTADO_TONE: Record<EstadoConversacion, 'ok' | 'warn' | 'neutral'> = { bot: 'ok', persona: 'warn', cerrada: 'neutral' };

/** La cuenta, el negocio que se reconoce, su nombre en WhatsApp o el número. */
const quienEs = (c: Conversacion): string => c.cuenta?.nombre || c.negocio || c.nombrePerfil || c.numero;

function fecha(ms: number | null): string {
  return ms ? new Date(ms).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' }) : '—';
}

function avisoVariables(v: Variables): string {
  if (!v.servicio) return 'Se ha guardado. Elige el servicio del bot para que reciba las variables.';
  if (v.manuales.length) return `Se ha guardado. Las variables configuradas manualmente no han cambiado: ${v.manuales.join(', ')}.`;
  if (v.desplegado) return 'Se ha guardado y se ha vuelto a desplegar el bot.';
  return 'Se ha guardado.';
}

export default function WhatsAppPage() {
  const [params, setParams] = useSearchParams();
  const vista = params.get('ver') === 'ajustes' ? 'ajustes' : 'bandeja';
  return (
    <div className="mx-auto max-w-[70rem] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        title="WhatsApp"
        className="mb-6"
      />
      <Segmented
        className="mb-5"
        label="Sección"
        options={[
          { key: 'bandeja', label: 'Bandeja' },
          { key: 'ajustes', label: 'Ajustes' },
        ]}
        value={vista}
        onChange={(k) => setParams(k === 'ajustes' ? { ver: 'ajustes' } : {}, { replace: true })}
      />
      {vista === 'bandeja' ? <Bandeja /> : <AjustesWhatsApp />}
    </div>
  );
}

// ---------- Bandeja ----------

function Bandeja() {
  const [params, setParams] = useSearchParams();
  const seleccion = params.get('id');
  const [estado, setEstado] = useState<'' | EstadoConversacion>('');
  const ancho = useMediaQuery('(min-width: 1024px)');

  const lista = useQuery({
    queryKey: ['whatsapp', 'conversaciones', estado],
    queryFn: () => api.get<{ conversaciones: Conversacion[]; pendientes: number; salidasSinConfirmar?: number }>(`/whatsapp/conversaciones${estado ? `?estado=${estado}` : ''}`),
    refetchInterval: 20_000,
    placeholderData: (prev) => prev,
  });

  const elegir = (id: string | null) => {
    const p = new URLSearchParams(params);
    if (id) p.set('id', id);
    else p.delete('id');
    setParams(p);
  };

  const conversaciones = lista.data?.conversaciones ?? [];
  const listaVisible = ancho || !seleccion;

  return (
    <div className={cx('grid grid-cols-[minmax(0,1fr)] gap-5', seleccion && ancho && 'lg:grid-cols-[minmax(0,23.75rem)_minmax(0,1fr)]')}>
      {listaVisible && (
        <section className="card min-w-0 self-start overflow-hidden">
          <div className="border-b border-line px-5 py-3">
            <FilaFiltros etiqueta="Filtrar por estado">
            <Chip active={estado === ''} onClick={() => setEstado('')}>
              Todas
            </Chip>
            {(['persona', 'bot', 'cerrada'] as const).map((s) => (
              <Chip key={s} active={estado === s} onClick={() => setEstado(s)}>
                {ESTADO_LABEL[s]}
                {s === 'persona' && (lista.data?.pendientes ?? 0) > 0 && <span className="tnum text-acc-soft">{lista.data?.pendientes}</span>}
              </Chip>
            ))}
          </FilaFiltros>
          </div>
          {(lista.data?.salidasSinConfirmar ?? 0) > 0 && (
            <p className="border-b border-line bg-warn/[.07] px-5 py-3 text-xs text-warn" role="status">
              Envíos sin confirmar: {lista.data?.salidasSinConfirmar}. {lista.data?.salidasSinConfirmar === 1 ? 'No consta si Meta lo aceptó. Revísalo antes de volver a enviarlo.' : 'No consta si Meta los aceptó. Revísalos antes de volver a enviarlos.'}
            </p>
          )}
          {lista.isLoading ? (
            <div className="flex flex-col gap-2 p-4">
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          ) : lista.isError ? (
            <ErrorState compact error={lista.error} onRetry={() => lista.refetch()} retrying={lista.isFetching} />
          ) : conversaciones.length === 0 ? (
            <EmptyState compact icon={<MessageCircle size={18} />} title="Sin conversaciones" description="Las conversaciones de WhatsApp aparecerán aquí." />
          ) : (
            <ul className="divide-y divide-line">
              {conversaciones.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => elegir(c.id)}
                    className={cx('flex w-full min-w-0 flex-col gap-1 px-5 py-3 text-left hover:bg-surface2', seleccion === c.id && 'bg-surface2')}
                    aria-current={seleccion === c.id ? 'true' : undefined}
                  >
                    <span className="flex min-w-0 items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-sm font-medium">{quienEs(c)}</span>
                      <StatusBadge tone={ESTADO_TONE[c.estado]} label={ESTADO_LABEL[c.estado]} />
                    </span>
                    <span className="flex min-w-0 items-center justify-between gap-2 text-xs text-sub">
                      <span className="min-w-0 truncate">
                        {c.numero}
                        {c.cuenta ? ` · ${c.cuenta.codigo}` : c.negocio ? ' · negocio con propuesta' : ' · sin verificar'}
                      </span>
                      <span className="shrink-0">{c.ultimoMensaje ? timeAgo(c.ultimoMensaje) : ''}</span>
                    </span>
                    {c.estado === 'persona' && c.motivo && <span className="line-clamp-2 text-xs text-sub">{c.motivo}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {seleccion && <DetalleConversacion id={seleccion} onVolver={() => elegir(null)} mostrarVolver={!ancho} />}
    </div>
  );
}

function DetalleConversacion({ id, onVolver, mostrarVolver }: { id: string; onVolver: () => void; mostrarVolver: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [texto, setTexto] = useState('');
  const [cerrar, setCerrar] = useState(false);

  const detalle = useQuery({
    queryKey: ['whatsapp', 'conversacion', id],
    queryFn: () => api.get<{ conversacion: Conversacion; mensajes: Mensaje[] }>(`/whatsapp/conversaciones/${encodeURIComponent(id)}`),
    refetchInterval: 15_000,
  });

  const refrescar = () => {
    void qc.invalidateQueries({ queryKey: ['whatsapp'] });
  };

  // Se abre por el último mensaje y lo sigue al llegar uno nuevo; en el móvil, el primero queda lejos del cuadro de respuesta.
  const hilo = useRef<HTMLOListElement>(null);
  const ultimoId = detalle.data?.mensajes.at(-1)?.id;
  useLayoutEffect(() => {
    if (hilo.current) hilo.current.scrollTop = hilo.current.scrollHeight;
  }, [id, ultimoId]);

  const responder = useMutation({
    mutationFn: () => api.post(`/whatsapp/conversaciones/${encodeURIComponent(id)}/responder`, { texto }),
    onSuccess: () => {
      setTexto('');
      toast('Respuesta en cola de envío', 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const cierre = useMutation({
    mutationFn: () => api.post(`/whatsapp/conversaciones/${encodeURIComponent(id)}/cerrar`),
    onSuccess: () => {
      setCerrar(false);
      toast('Devuelta al asistente', 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (detalle.isLoading)
    return (
      <section className="card flex flex-col gap-3 p-5">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-40" />
      </section>
    );
  if (detalle.isError || !detalle.data)
    return (
      <section className="card">
        <ErrorState error={detalle.error} onRetry={() => detalle.refetch()} retrying={detalle.isFetching} />
      </section>
    );

  const c = detalle.data.conversacion;
  const mensajes = detalle.data.mensajes;

  return (
    <section className="card flex min-w-0 flex-col">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          {mostrarVolver && (
            <button type="button" onClick={onVolver} className="mb-2 inline-flex items-center gap-1 text-xs text-sub hover:text-txt">
              <ArrowLeft size={13} /> Volver a la bandeja
            </button>
          )}
          <h2 className="truncate text-base font-semibold">{quienEs(c)}</h2>
          <p className="mt-0.5 text-xs text-sub">
            {c.numero}
            {c.cuenta ? (
              <>
                {' · '}
                <Link className="underline-offset-2 hover:underline" to={`/workspaces/${encodeURIComponent(c.cuenta.id)}`}>
                  {c.cuenta.codigo}
                </Link>
              </>
            ) : (
              c.negocio ? ' · negocio con propuesta' : ' · número sin verificar'
            )}
            {c.avisosWhatsapp ? ' · recibe avisos por WhatsApp' : ''}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge tone={ESTADO_TONE[c.estado]} label={ESTADO_LABEL[c.estado]} />
          {c.estado !== 'cerrada' && (
            <Button size="sm" variant="secondary" onClick={() => setCerrar(true)}>
              <X size={13} /> {c.negocio ? 'Cerrar' : 'Devolver al asistente'}
            </Button>
          )}
        </div>
      </div>
      {(c.salidasSinConfirmar ?? 0) > 0 && (
        <p className="border-b border-line bg-warn/[.07] px-5 py-2.5 text-xs text-warn" role="status">
          Envíos sin confirmar para este número: {c.salidasSinConfirmar}. {c.salidasSinConfirmar === 1 ? 'No se enviará otra vez automáticamente.' : 'No se enviarán otra vez automáticamente.'}
        </p>
      )}
      {c.estado === 'persona' && c.motivo && (
        <div className="border-b border-line bg-warn/[.07] px-5 py-2.5 text-xs text-warn">Motivo de la derivación: {c.motivo}</div>
      )}

      <ol ref={hilo} className="flex max-h-[min(32.5rem,50dvh)] min-h-40 flex-col gap-2 overflow-y-auto px-5 py-4" aria-label="Mensajes">
        {mensajes.length === 0 && <li className="text-sm text-sub">Sin mensajes.</li>}
        {mensajes.map((m) => m.tipo === 'derivacion' ? (
          // La derivación queda anotada en la conversación, pero nunca se envía al cliente.
          <li key={m.id} className="self-center max-w-[85%] text-center text-[0.6875rem] text-subtle">
            Nota interna · {m.texto} · {fecha(m.fecha)}
          </li>
        ) : (
          <li key={m.id} className={cx('flex max-w-[85%] flex-col gap-0.5', m.direccion === 'out' ? 'self-end items-end' : 'self-start')}>
            <span
              className={cx(
                'whitespace-pre-wrap break-words rounded-xl px-3 py-2 text-sm',
                m.direccion === 'out' ? (m.autor === 'persona' ? 'bg-acc/15' : 'bg-surface2') : 'border border-line bg-surface',
              )}
            >
              {m.texto || `[${m.tipo}]`}
            </span>
            <span className="text-[0.6875rem] text-subtle">
              {m.direccion === 'in' ? 'Cliente' : m.autor === 'persona' ? 'Respuesta personal' : 'Automática'} · {fecha(m.fecha)}
            </span>
          </li>
        ))}
      </ol>

      <form
        className="flex flex-col gap-2 border-t border-line px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (texto.trim()) responder.mutate();
        }}
      >
        <Field
          label="Responder"
          hint={
            c.enVentana
              ? 'Se envía como «Equipo de Nubimio» y la conversación pasa a atención personal.'
              : 'Han pasado más de 24 horas desde el último mensaje del cliente: se envía la plantilla de aviso y el texto llega cuando responda.'
          }
        >
          <textarea className="input min-h-20" value={texto} maxLength={3500} onChange={(e) => setTexto(e.target.value)} />
        </Field>
        <div className="flex justify-end">
          <Button type="submit" size="sm" loading={responder.isPending} disabled={!texto.trim()}>
            <Send size={13} /> Enviar
          </Button>
        </div>
      </form>

      <ConfirmModal
        open={cerrar}
        title={c.negocio ? 'Cerrar la conversación' : 'Devolver al asistente'}
        message={c.negocio ? 'Se abrirá otra vez si el negocio vuelve a escribir, y la atenderá una persona.' : 'El asistente vuelve a contestar desde el próximo mensaje del cliente.'}
        confirmLabel={c.negocio ? 'Cerrar' : 'Devolver'}
        confirmVariant="primary"
        onConfirm={() => cierre.mutate()}
        onClose={() => setCerrar(false)}
        loading={cierre.isPending}
      />
    </section>
  );
}

// ---------- Ajustes ----------

function AjustesWhatsApp() {
  const datos = useQuery({ queryKey: ['whatsapp', 'ajustes'], queryFn: () => api.get<Ajustes>('/whatsapp/ajustes') });
  const proyectos = useQuery({ queryKey: ['projects'], queryFn: listarProyectos });

  if (datos.isLoading)
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-40" />
        <Skeleton className="h-40" />
      </div>
    );
  if (datos.isError || !datos.data) return <ErrorState error={datos.error} onRetry={() => datos.refetch()} retrying={datos.isFetching} />;
  return <FormAjustes key={JSON.stringify(datos.data)} ajustes={datos.data} proyectos={proyectos.data?.projects ?? []} />;
}

function FormAjustes({ ajustes, proyectos }: { ajustes: Ajustes; proyectos: Project[] }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [f, setF] = useState(() => ({
    activo: ajustes.activo,
    numeroPublico: ajustes.numeroPublico,
    phoneNumberId: ajustes.phoneNumberId,
    wabaId: ajustes.wabaId,
    graphVersion: ajustes.graphVersion,
    serviceId: ajustes.serviceId,
    adminNumber: ajustes.adminNumber,
    umbral: String(ajustes.dondominioUmbralCents / 100),
    desde: ajustes.silencio.desde,
    hasta: ajustes.silencio.hasta,
    topeIaDiario: String(ajustes.topeIaDiario),
    topeIaPorNumero: String(ajustes.topeIaPorNumero),
    topeAccionesDiario: String(ajustes.topeAccionesDiario),
    correoCambios: ajustes.correoCambios,
  }));
  // Comprobar y preparar usan lo guardado: con cambios pendientes dirían que falta lo que ya está escrito.
  const [guardado, setGuardado] = useState(f);
  const [token, setToken] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [pin, setPin] = useState('');
  const [revocar, setRevocar] = useState(false);

  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((prev) => ({ ...prev, [k]: v }));
  const refrescar = () => void qc.invalidateQueries({ queryKey: ['whatsapp', 'ajustes'] });

  const guardar = useMutation({
    mutationFn: () =>
      api.put<{ ajustes: Ajustes; variables: Variables }>('/whatsapp/ajustes', {
        activo: f.activo,
        numeroPublico: f.numeroPublico,
        phoneNumberId: f.phoneNumberId,
        wabaId: f.wabaId,
        graphVersion: f.graphVersion,
        serviceId: f.serviceId,
        adminNumber: f.adminNumber,
        dondominioUmbralCents: Math.round(Number(f.umbral.replace(',', '.')) * 100) || 0,
        silencio: { desde: f.desde, hasta: f.hasta },
        topeIaDiario: Number(f.topeIaDiario) || 0,
        topeIaPorNumero: Number(f.topeIaPorNumero) || 0,
        topeAccionesDiario: Number(f.topeAccionesDiario) || 0,
        correoCambios: f.correoCambios,
        ...(token ? { token } : {}),
        ...(appSecret ? { appSecret } : {}),
      }),
    onSuccess: (r) => {
      setGuardado(f);
      setToken('');
      setAppSecret('');
      toast(avisoVariables(r.variables), 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const borrarSecreto = useMutation({
    mutationFn: (campo: 'token' | 'appSecret') => api.put('/whatsapp/ajustes', { [campo]: '' }),
    onSuccess: () => {
      toast('Se ha eliminado', 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const guardarPin = useMutation({
    mutationFn: () => api.put('/whatsapp/pin', { pin }),
    onSuccess: () => {
      setPin('');
      toast('PIN guardado', 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const emitir = useMutation({
    mutationFn: () => api.post<{ variables: Variables }>('/whatsapp/clave'),
    onSuccess: (r) => {
      toast(r.variables.manuales.includes('SKYWAY_WHATSAPP_KEY') ? 'Clave emitida. La variable SKYWAY_WHATSAPP_KEY tiene un valor manual: cámbialo en el servicio.' : 'Clave emitida y guardada en el servicio del bot', 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const revocacion = useMutation({
    mutationFn: () => api.del('/whatsapp/clave'),
    onSuccess: () => {
      setRevocar(false);
      toast('Clave revocada', 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const pendiente = JSON.stringify(f) !== JSON.stringify(guardado) || !!token || !!appSecret;
  const descartar = () => {
    setF(guardado);
    setToken('');
    setAppSecret('');
  };

  const servicios = proyectos.flatMap((p) => (p.services ?? []).filter((s) => s.type !== 'database').map((s) => ({ id: s.id, label: `${p.name} / ${s.name}` })));

  return (
    <div className="flex flex-col gap-5">
      <section className="card flex flex-col gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold">Servicio</h2>
            <p className="mt-0.5 text-sm text-sub">Con el servicio activo y el número público configurado, los correos y las facturas de los clientes incluyen la línea de WhatsApp con su código.</p>
          </div>
          <Toggle checked={f.activo} onChange={(v) => set('activo', v)} label="WhatsApp activo" />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Número público" hint={ajustes.numeroPublicoLegible ? `Se muestra como ${ajustes.numeroPublicoLegible}.` : 'El que ven los clientes, con prefijo (España por defecto).'}>
            <input className="input" inputMode="tel" value={f.numeroPublico} onChange={(e) => set('numeroPublico', e.target.value)} />
          </Field>
          <Field label="Número de la administración" hint="Recibe las derivaciones y los avisos (saldo de Dondominio, pagos, altas).">
            <input className="input" inputMode="tel" value={f.adminNumber} onChange={(e) => set('adminNumber', e.target.value)} />
          </Field>
          <Field label="Servicio del bot" hint="Skyway escribe sus variables en este servicio y lo vuelve a desplegar al guardar.">
            <select className="input" value={f.serviceId} onChange={(e) => set('serviceId', e.target.value)}>
              <option value="">Sin servicio</option>
              {servicios.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
              {ajustes.servicio && !servicios.some((s) => s.id === ajustes.servicio?.id) && <option value={ajustes.servicio.id}>{ajustes.servicio.name}</option>}
            </select>
          </Field>
          <Field label="URL del webhook" hint="Se configura en Meta junto con el token de verificación.">
            <div className="flex min-w-0 items-center gap-2">
              <input className="input min-w-0" readOnly value={ajustes.webhookUrl ?? 'El servicio del bot aún no tiene dominio'} />
              {ajustes.webhookUrl && <CopyButton value={ajustes.webhookUrl} />}
            </div>
          </Field>
          <Field label="Token de verificación del webhook">
            <div className="flex min-w-0 items-center gap-2">
              <input className="input min-w-0 font-mono" readOnly value={ajustes.verifyToken} />
              {ajustes.verifyToken && <CopyButton value={ajustes.verifyToken} />}
            </div>
          </Field>
        </div>
      </section>

      <section className="card flex flex-col gap-4 p-5">
        <div>
          <h2 className="text-base font-semibold">Meta (WhatsApp Cloud API)</h2>
          <p className="mt-0.5 text-sm text-sub">El token y el secreto de la aplicación se guardan cifrados y nunca se vuelven a mostrar.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Identificador del número (Phone number ID)">
            <input className="input" inputMode="numeric" value={f.phoneNumberId} onChange={(e) => set('phoneNumberId', e.target.value)} />
          </Field>
          <Field label="Identificador de la cuenta (WABA ID)">
            <input className="input" inputMode="numeric" value={f.wabaId} onChange={(e) => set('wabaId', e.target.value)} />
          </Field>
          <Field label="Versión de la API" hint="Con la forma v23.0.">
            <input className="input" value={f.graphVersion} onChange={(e) => set('graphVersion', e.target.value)} />
          </Field>
          <div />
          <Field label="Token de acceso" hint={ajustes.hasToken ? 'Guardado. Escribe otro para cambiarlo.' : 'Sin configurar.'}>
            <div className="flex min-w-0 items-center gap-2">
              <input className="input min-w-0" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
              {ajustes.hasToken && (
                <Button size="sm" variant="secondary" onClick={() => borrarSecreto.mutate('token')} loading={borrarSecreto.isPending}>
                  Eliminar
                </Button>
              )}
            </div>
          </Field>
          <Field label="Secreto de la aplicación" hint={ajustes.hasAppSecret ? 'Guardado. Escribe otro para cambiarlo.' : 'Sin configurar. El bot lo usa para comprobar la firma de cada webhook.'}>
            <div className="flex min-w-0 items-center gap-2">
              <input className="input min-w-0" type="password" autoComplete="off" value={appSecret} onChange={(e) => setAppSecret(e.target.value)} />
              {ajustes.hasAppSecret && (
                <Button size="sm" variant="secondary" onClick={() => borrarSecreto.mutate('appSecret')} loading={borrarSecreto.isPending}>
                  Eliminar
                </Button>
              )}
            </div>
          </Field>
        </div>
      </section>

      <ConexionMeta pendiente={pendiente} />

      <section className="card flex flex-col gap-4 p-5">
        <div>
          <h2 className="text-base font-semibold">Avisos y topes</h2>
          <p className="mt-0.5 text-sm text-sub">Durante el horario de silencio solo llegan los avisos urgentes.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Aviso de saldo de Dondominio por debajo de (€)">
            <input className="input" inputMode="decimal" value={f.umbral} onChange={(e) => set('umbral', e.target.value)} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Silencio desde">
              <input className="input" type="time" value={f.desde} onChange={(e) => set('desde', e.target.value)} />
            </Field>
            <Field label="Hasta">
              <input className="input" type="time" value={f.hasta} onChange={(e) => set('hasta', e.target.value)} />
            </Field>
          </div>
          <Field label="Tope diario de respuestas con IA" hint="Entre todos los números. Al llegar, el bot responde con el menú. Con 0, sin IA.">
            <input className="input" inputMode="numeric" value={f.topeIaDiario} onChange={(e) => set('topeIaDiario', e.target.value)} />
          </Field>
          <Field label="Tope diario de respuestas con IA por número" hint="Para cada cliente. Con 0, sin IA.">
            <input className="input" inputMode="numeric" value={f.topeIaPorNumero} onChange={(e) => set('topeIaPorNumero', e.target.value)} />
          </Field>
          <Field label="Tope diario de acciones" hint="Pagos, solicitudes, buzones y dominios propuestos por el bot.">
            <input className="input" inputMode="numeric" value={f.topeAccionesDiario} onChange={(e) => set('topeAccionesDiario', e.target.value)} />
          </Field>
          <Field label="Correo para los cambios" hint="Recibe las fotografías de los cambios solicitados por WhatsApp. Si se deja vacío, se utiliza el correo de ayuda.">
            <input className="input" type="email" value={f.correoCambios} onChange={(e) => set('correoCambios', e.target.value)} />
          </Field>
        </div>
      </section>

      <section className="card flex flex-col gap-4 p-5">
        <div>
          <h2 className="text-base font-semibold">Acceso del bot</h2>
          <p className="mt-0.5 text-sm text-sub">
            La clave del bot solo abre las rutas del WhatsApp. Se guarda directamente en la variable SKYWAY_WHATSAPP_KEY del servicio y no se muestra.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 text-sm">
            {ajustes.clave ? (
              <>
                <span className="font-mono">{ajustes.clave.prefix}…</span>
                <span className="text-sub">
                  {' '}
                  · emitida {fecha(ajustes.clave.createdAt)} · caduca {fecha(ajustes.clave.expiresAt)}
                  {ajustes.clave.lastUsedAt ? ` · último uso: ${timeAgo(ajustes.clave.lastUsedAt)}` : ' · sin uso'}
                </span>
              </>
            ) : (
              <span className="text-sub">{ajustes.serviceId ? 'Sin clave emitida.' : 'Para emitir la clave, elige antes el servicio del bot y guarda los ajustes.'}</span>
            )}
          </div>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => emitir.mutate()} loading={emitir.isPending} disabled={!ajustes.serviceId}>
              <KeyRound size={13} /> {ajustes.clave ? 'Renovar clave' : 'Emitir clave'}
            </Button>
            {ajustes.clave && (
              <Button size="sm" variant="secondary" onClick={() => setRevocar(true)}>
                Revocar
              </Button>
            )}
          </div>
        </div>
        <form
          className="flex flex-wrap items-end gap-3 border-t border-line pt-4"
          onSubmit={(e) => {
            e.preventDefault();
            guardarPin.mutate();
          }}
        >
          <Field label="PIN de la administración" hint={ajustes.hasPin ? 'Configurado. Se solicita en WhatsApp para consultar y responder; es válido durante 12 horas.' : 'Sin configurar. Entre 6 y 12 cifras.'}>
            <input className="input w-48" type="password" inputMode="numeric" autoComplete="new-password" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} maxLength={12} />
          </Field>
          <Button type="submit" size="sm" variant="secondary" loading={guardarPin.isPending} disabled={pin.length < 6}>
            {ajustes.hasPin ? 'Cambiar PIN' : 'Guardar PIN'}
          </Button>
        </form>
      </section>

      <EditorBar dirty={pendiente} saving={guardar.isPending} onSave={() => guardar.mutate()} onDiscard={descartar} saveLabel="Guardar ajustes" />

      <ConfirmModal
        open={revocar}
        title="Revocar la clave del bot"
        message="El bot dejará de poder hablar con Skyway hasta que se emita otra clave."
        confirmLabel="Revocar"
        onConfirm={() => revocacion.mutate()}
        onClose={() => setRevocar(false)}
        loading={revocacion.isPending}
      />
    </div>
  );
}

/** Comprobar en Meta lo guardado y configurar lo que falte. */
function ConexionMeta({ pendiente }: { pendiente: boolean }) {
  const toast = useToast();
  const [puntos, setPuntos] = useState<PuntoMeta[]>([]);
  const comprobar = useMutation({
    mutationFn: () => api.get<{ puntos: PuntoMeta[] }>('/whatsapp/meta'),
    onSuccess: (r) => setPuntos(r.puntos),
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const preparar = useMutation({
    mutationFn: () => api.post<{ puntos: PuntoMeta[]; hechos: string[]; errores: string[] }>('/whatsapp/meta/preparar'),
    onSuccess: (r) => {
      setPuntos(r.puntos);
      if (r.errores.length) toast(r.errores.join(' '), 'err');
      else toast(r.hechos.length ? 'Conexión preparada en Meta' : 'No ha sido necesario ningún cambio en Meta', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const [pin, setPin] = useState('');
  const registrar = useMutation({
    mutationFn: () => api.post<{ puntos: PuntoMeta[]; registrado: boolean; error: string | null }>('/whatsapp/meta/registrar', { pin }),
    onSuccess: (r) => {
      setPuntos(r.puntos);
      if (r.registrado) setPin('');
      toast(r.error ?? 'Número registrado, con los mensajes en Alemania', r.error ? 'err' : 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const [confirmar, setConfirmar] = useState(false);
  const retirar = useMutation({
    mutationFn: () => api.post<{ puntos: PuntoMeta[]; retirado: boolean; error: string | null }>('/whatsapp/meta/retirar'),
    onSuccess: (r) => {
      setPuntos(r.puntos);
      setConfirmar(false);
      toast(r.error ?? 'Número retirado. Ya puedes registrarlo en la aplicación del móvil', r.error ? 'err' : 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const ocupado = comprobar.isPending || preparar.isPending || registrar.isPending || retirar.isPending;
  return (
    <section className="card flex flex-col gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Conexión con Meta</h2>
          <p className="mt-0.5 text-sm text-sub">Utiliza los datos guardados. Preparar configura en Meta los avisos y las plantillas.</p>
          {pendiente && <p className="mt-1 text-sm text-warn">Hay cambios sin guardar. Guarda los ajustes para continuar.</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => comprobar.mutate()} loading={comprobar.isPending} disabled={ocupado || pendiente}>
            Comprobar
          </Button>
          <Button size="sm" onClick={() => preparar.mutate()} loading={preparar.isPending} disabled={ocupado || pendiente}>
            Preparar en Meta
          </Button>
        </div>
      </div>
      {puntos.length > 0 && (
        <ul className="divide-y divide-line border-t border-line">
          {puntos.map((p) => (
            <li key={p.id} className="flex items-start justify-between gap-3 py-2.5 text-sm">
              <div className="min-w-0">
                <div className="font-medium">{p.titulo}</div>
                <div className="text-sub">{p.detalle}</div>
              </div>
              <StatusBadge tone={PUNTO_TONE[p.estado]} label={PUNTO_LABEL[p.estado]} />
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap items-end gap-3 border-t border-line pt-4"
        onSubmit={(e) => {
          e.preventDefault();
          registrar.mutate();
        }}
      >
        <div className="w-full max-w-sm">
          <Field label="Registrar un número nuevo" hint="Elige un PIN de 6 cifras y guárdalo: Meta lo pide si el número cambia de sistema. Los mensajes se guardan en Alemania. El número de prueba no lo necesita.">
            <input className="input w-48" type="password" inputMode="numeric" autoComplete="new-password" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} maxLength={6} />
          </Field>
        </div>
        <Button type="submit" size="sm" variant="secondary" loading={registrar.isPending} disabled={pin.length !== 6 || ocupado || pendiente}>
          Registrar número
        </Button>
      </form>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
        <div className="min-w-0">
          <div className="text-sm font-medium">Volver a la aplicación del móvil</div>
          <p className="mt-0.5 text-sm text-sub">Retira el número de Meta para registrarlo otra vez en WhatsApp Business.</p>
        </div>
        <Button size="sm" variant="secondary" onClick={() => setConfirmar(true)} disabled={ocupado || pendiente}>
          Retirar número
        </Button>
      </div>
      <ConfirmModal
        open={confirmar}
        title="Retirar el número"
        message="El asistente dejará de recibir y de contestar mensajes en este número. Las conversaciones se conservan en Skyway y no aparecerán en el móvil."
        confirmLabel="Retirar número"
        typeToConfirm="retirar"
        typeToConfirmIgnoreCase
        onConfirm={() => retirar.mutate()}
        onClose={() => setConfirmar(false)}
        loading={retirar.isPending}
      />
    </section>
  );
}
