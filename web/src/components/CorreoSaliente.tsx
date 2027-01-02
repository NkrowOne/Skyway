import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Plug, RefreshCw, Send, Unplug } from 'lucide-react';
import { api, ApiError } from '../api';
import type {
  BuzonMailway,
  ClienteMailway,
  CorreoAjustes,
  EnvioCorreo,
  PruebaCorreo,
  TransporteCorreo,
} from '../plataforma';
import { cx, fmtDateTime } from '../utils';
import CorreosPreparados from './CorreosPreparados';
import { Button, Chip, ConfirmModal, EmptyState, ErrorState, Field, Modal, Segmented, Skeleton, StatusBadge, Toggle, useToast } from './ui';

/** Tipos de correo que envía Skyway, en español legible. */
const TIPO_CORREO: Record<string, string> = {
  quote: 'Presupuesto',
  quote_accepted: 'Presupuesto aceptado',
  quote_reminder: 'Recordatorio de presupuesto',
  quote_payment_reminder: 'Recordatorio de pago',
  invoice: 'Factura',
  invoice_paid: 'Confirmación de un pago',
  invoice_overdue: 'Aviso de impago',
  welcome: 'Bienvenida',
  portal_access: 'Acceso al Área de clientes',
  services_active: 'Servicios activos',
  ai_key: 'Clave de IA',
  invite: 'Invitación',
  site_access: 'Contraseña de SFTP',
  password: 'Restablecer contraseña',
  brand: 'Aviso',
  admin_notice: 'Aviso interno',
  request_reply: 'Respuesta a una solicitud',
  request_ack: 'Solicitud recibida',
  request_area: 'Solicitud enviada desde el Área',
  request_done: 'Solicitud resuelta',
  request_whatsapp: 'Solicitud enviada por WhatsApp',
  test: 'Prueba',
  preparado: 'Correo preparado',
  renewal_reminder: 'Recordatorio de renovación',
  renewal_notice: 'Aviso previo de renovación',
  card_charge_failed: 'Renovación sin cobrar con la tarjeta',
  mailbox_full: 'Buzón próximo a su límite',
  assistant_usage: 'Uso del asistente',
  alta_web: 'Alta de servicios',
  legal_sign: 'Documento para firmar',
  legal_code: 'Código para firmar',
  legal_copy: 'Copia de un documento firmado',
  legal_change: 'Cambio en un texto legal',
  legal_fin_contrato: 'Fin de los servicios',
  legal_fin_previsto: 'Fecha de fin de los servicios',
  legal_fin_anulado: 'Fin de los servicios anulado',
  legal_supresion: 'Certificado de supresión',
  access_export: 'Descarga de datos',
  access_alojamiento: 'Clave de alojamiento',
  domain_transfer_ready: 'Dominio preparado para el traslado',
  domain_transfer_dns_deadline: 'Plazo para cambiar los servidores DNS',
  domain_transfer_dns_removed: 'Servidores DNS retirados',
  domain_transfer_code_needed: 'Código de traslado por escribir',
  domain_transfer_waiting: 'Código de traslado en comprobación',
  domain_transfer_requested: 'Traslado de dominio por aceptar',
  domain_transfer_code_rejected: 'Código de traslado no válido',
  domain_transfer_code_notice: 'Aviso de código de traslado solicitado',
  domain_transferred_in: 'Dominio trasladado a Nubimio',
  domain_verification: 'Confirmación del correo de un dominio',
  domain_transfer_failed: 'Traslado de dominio sin completar',
  whatsapp_codigo: 'Código de WhatsApp',
  whatsapp_vinculado: 'Número de WhatsApp vinculado',
};

export function tipoCorreo(kind: string): string {
  if (TIPO_CORREO[kind]) return TIPO_CORREO[kind];
  const texto = kind.replace(/[_-]+/g, ' ').trim();
  return texto ? texto.charAt(0).toUpperCase() + texto.slice(1) : 'Otro';
}

const VIA: Record<string, string> = { mailway: 'Mailway', smtp: 'SMTP' };
const via = (t: string) => VIA[t] ?? t;

const ERRORES_CORREO: Record<string, string> = {
  mailway_not_connected: 'Primero conecta Mailway con un buzón remitente.',
  mailway_not_configured: 'Mailway no está conectado a Skyway. Configúralo en la sección «Correo (Mailway)».',
  mailway_error: 'No se ha podido conectar con Mailway. Vuelve a intentarlo en unos minutos.',
  mailbox_not_found: 'El buzón ya no existe en Mailway. Elige otro.',
  mailbox_suspended: 'El buzón está suspendido. Elige otro.',
  conflict: 'Otro administrador ha cambiado la conexión mientras tanto. Vuelve a intentarlo.',
};

export function mensajeError(err: unknown, tabla: Record<string, string> = ERRORES_CORREO): string {
  if (err instanceof ApiError) return (err.code && tabla[err.code]) || err.message;
  return err instanceof Error ? err.message : 'Ha ocurrido un error inesperado.';
}

const AJUSTES_KEY = ['mailSettings'];

export default function CorreoSaliente() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [conectar, setConectar] = useState(false);
  const [desconectar, setDesconectar] = useState(false);
  const [para, setPara] = useState('');
  const [prueba, setPrueba] = useState<{ ok: boolean; texto: string } | null>(null);
  const [filtro, setFiltro] = useState<'all' | 'sent' | 'failed'>('all');

  const ajustes = useQuery({ queryKey: AJUSTES_KEY, queryFn: () => api.get<CorreoAjustes>('/mail/settings') });
  const log = useQuery({
    queryKey: ['mailLog', filtro],
    queryFn: () => api.get<{ items: EnvioCorreo[] }>(`/mail/log?limit=30${filtro === 'all' ? '' : `&status=${filtro}`}`),
  });

  const guardar = useMutation({
    mutationFn: (body: { transport?: TransporteCorreo; fallbackSmtp?: boolean }) => api.put<CorreoAjustes>('/mail/settings', body),
    onSuccess: (data) => {
      queryClient.setQueryData(AJUSTES_KEY, data);
      toast('Ajustes de correo guardados.', 'ok');
    },
    onError: (e) => toast(mensajeError(e), 'err'),
  });

  const quitar = useMutation({
    mutationFn: () => api.post<unknown>('/mail/mailway/disconnect'),
    onSuccess: () => {
      setDesconectar(false);
      queryClient.invalidateQueries({ queryKey: AJUSTES_KEY });
      toast('Mailway desconectado.', 'ok');
    },
    onError: (e) => toast(mensajeError(e), 'err'),
  });

  const probar = useMutation({
    mutationFn: () => api.post<PruebaCorreo>('/mail/test', para.trim() ? { to: para.trim() } : {}),
    onSuccess: (r) => {
      setPrueba(
        r.ok
          ? { ok: true, texto: `Enviado a ${r.to}${r.transport ? ` por ${via(r.transport)}` : ''}.` }
          : { ok: false, texto: `No se ha podido enviar a ${r.to}: ${r.error ?? 'error desconocido'}` },
      );
      queryClient.invalidateQueries({ queryKey: ['mailLog'] });
    },
    onError: (e) => setPrueba({ ok: false, texto: mensajeError(e) }),
  });

  const a = ajustes.data;

  return (
    <div className="space-y-5">
      {ajustes.isLoading ? (
        <Skeleton className="h-28 w-full" />
      ) : ajustes.isError || !a ? (
        <ErrorState compact error={ajustes.error} onRetry={() => ajustes.refetch()} retrying={ajustes.isFetching} />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Segmented<TransporteCorreo>
              label="Envío del correo"
              value={a.transport}
              onChange={(transport) => {
                if (a.transport === transport) return;
                // El servidor no deja elegir Mailway sin un buzón conectado: se guía hacia la conexión.
                if (transport === 'mailway' && !a.mailway.connected) {
                  if (a.mailway.configured) setConectar(true);
                  else toast('Primero conecta Skyway con Mailway en la sección «Correo (Mailway)».', 'info');
                  return;
                }
                guardar.mutate({ transport });
              }}
              options={[
                { key: 'mailway', label: 'Mailway (recomendado)' },
                { key: 'smtp', label: 'SMTP' },
              ]}
            />
            <span aria-live="polite">
              <StatusBadge
                tone={a.ready ? 'ok' : 'warn'}
                label={a.ready ? 'Listo para enviar' : 'Falta configurar'}
              />
            </span>
          </div>

          {
            <div className="rounded-lg border border-line bg-bg p-3.5">
              {!a.mailway.configured ? (
                <p className="text-xs leading-5 text-sub">
                  Falta conectar Mailway.{' '}
                  <Link to="/settings#mailway" className="font-medium text-acc-soft underline-offset-2 hover:underline">
                    Conectar
                  </Link>
                </p>
              ) : a.mailway.connected ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 text-xs leading-5 text-sub">
                    <p>
                      Remitente: <span className="break-all font-mono text-txt">{a.mailway.senderEmail}</span>
                    </p>
                    <p className="text-subtle">
                      Cliente de Mailway: {a.mailway.clientName ?? a.mailway.clientId}
                      {a.mailway.keyPrefix && (
                        <>
                          {' · '}clave <span className="font-mono">{a.mailway.keyPrefix}…</span>
                        </>
                      )}
                    </p>
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => setDesconectar(true)}>
                    <Unplug size={13} /> Desconectar
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="min-w-0 text-xs leading-5 text-sub">
                    Elige el buzón de Mailway desde el que se enviarán los correos a clientes.
                  </p>
                  <Button size="sm" onClick={() => setConectar(true)}>
                    <Plug size={13} /> Conectar Mailway
                  </Button>
                </div>
              )}
            </div>
          }

          {a.transport === 'smtp' && !a.smtpConfigured && (
            <p className="text-xs leading-5 text-sub">
              Falta el servidor SMTP.{' '}
              <Link to="/accounting?tab=ajustes#correo" className="font-medium text-acc-soft underline-offset-2 hover:underline">
                Configurar
              </Link>
            </p>
          )}

          {a.transport === 'mailway' && (
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium text-txt">Si Mailway falla, enviar por SMTP</p>
                <p className="mt-0.5 text-xs leading-5 text-subtle">
                  {a.smtpConfigured
                    ? 'Se usa si Mailway no responde.'
                    : (
                      <>
                        Falta el servidor SMTP.{' '}
                        <Link to="/accounting?tab=ajustes#correo" className="font-medium text-acc-soft underline-offset-2 hover:underline">
                          Configurar
                        </Link>
                      </>
                    )}
                </p>
              </div>
              <Toggle
                label="Si Mailway falla, enviar por SMTP"
                checked={a.fallbackSmtp && a.smtpConfigured}
                disabled={!a.smtpConfigured || guardar.isPending}
                onChange={(fallbackSmtp) => guardar.mutate({ fallbackSmtp })}
              />
            </div>
          )}

          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              setPrueba(null);
              probar.mutate();
            }}
          >
            <Field label="Enviar correo de prueba" hint="Si lo dejas vacío, se envía a tu correo.">
              <div className="flex flex-wrap gap-2">
                <input
                  type="email"
                  className="input min-w-0 flex-1 basis-56"
                  placeholder="Ej.: destino@ejemplo.com"
                  value={para}
                  onChange={(e) => setPara(e.target.value)}
                />
                <Button type="submit" variant="secondary" loading={probar.isPending} disabled={!a.ready}>
                  <Send size={13} /> Enviar prueba
                </Button>
              </div>
            </Field>
            <p aria-live="polite" className={cx('text-xs leading-5', prueba ? (prueba.ok ? 'text-ok' : 'text-err') : 'sr-only')}>
              {prueba?.texto}
            </p>
          </form>
        </>
      )}

      <CorreosPreparados />

      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-txt">Últimos envíos</h3>
          <div className="flex items-center gap-2">
            <Segmented<'all' | 'sent' | 'failed'>
              size="sm"
              label="Filtrar por estado"
              value={filtro}
              onChange={setFiltro}
              options={[
                { key: 'all', label: 'Todos' },
                { key: 'sent', label: 'Enviados' },
                { key: 'failed', label: 'Fallidos' },
              ]}
            />
            <Button variant="ghost" size="sm" onClick={() => log.refetch()} loading={log.isFetching} aria-label="Actualizar envíos">
              {!log.isFetching && <RefreshCw size={13} />}
            </Button>
          </div>
        </div>
        <ListaEnvios items={log.data?.items} loading={log.isLoading} error={log.isError ? log.error : null} onRetry={() => log.refetch()} filtrado={filtro !== 'all'} />
      </div>

      {conectar && (
        <ConectarMailway
          onClose={() => setConectar(false)}
          onDone={() => {
            setConectar(false);
            queryClient.invalidateQueries({ queryKey: AJUSTES_KEY });
            toast('Mailway conectado. Ya puedes elegirlo como vía de envío.', 'ok');
          }}
        />
      )}
      <ConfirmModal
        open={desconectar}
        onClose={() => setDesconectar(false)}
        onConfirm={() => quitar.mutate()}
        loading={quitar.isPending}
        title="Desconectar Mailway"
        message="Se revoca la clave del buzón remitente y el correo a clientes dejará de enviarse por Mailway hasta que lo vuelvas a conectar."
        confirmLabel="Desconectar"
      />
    </div>
  );
}

function ListaEnvios({
  items,
  loading,
  error,
  onRetry,
  filtrado,
}: {
  items: EnvioCorreo[] | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  filtrado: boolean;
}) {
  if (loading) return <Skeleton className="h-24 w-full" />;
  if (error) return <ErrorState compact title="No se han podido cargar los envíos" error={error} onRetry={onRetry} />;
  if (!items || items.length === 0) {
    return (
      <EmptyState
        compact
        title={filtrado ? 'Ningún envío con ese estado' : 'Todavía no se ha enviado ningún correo'}
        description={filtrado ? 'Prueba con otro filtro.' : 'Aquí aparecerán los presupuestos, facturas y avisos que envíe Skyway.'}
      />
    );
  }
  return (
    <ul className="divide-y divide-line rounded-lg border border-line">
      {items.map((e) => (
        <li key={e.id} className="flex flex-wrap items-start gap-x-4 gap-y-1 px-3 py-2.5 text-xs">
          <div className="min-w-0 flex-1 basis-60">
            <p className="truncate font-medium text-txt" title={e.subject}>
              {e.subject || '(sin asunto)'}
            </p>
            <p className="truncate text-subtle" title={e.to}>
              {e.to}
            </p>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <Chip size="sm">{tipoCorreo(e.kind)}</Chip>
            <span className="text-sub">{via(e.transport)}</span>
            <StatusBadge tone={e.status === 'sent' ? 'ok' : 'err'} label={e.status === 'sent' ? 'Enviado' : 'Fallido'} />
            <span className="tnum text-subtle">{fmtDateTime(e.ts)}</span>
          </div>
          {e.error && <p className="w-full break-words text-err" title={e.errorOriginal ?? undefined}>{e.error}</p>}
        </li>
      ))}
    </ul>
  );
}

function ConectarMailway({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [clienteId, setClienteId] = useState('');
  const [buzonId, setBuzonId] = useState('');

  const clientes = useQuery({
    queryKey: ['mailSenders'],
    queryFn: () => api.get<{ clients: ClienteMailway[] }>('/mail/mailway/senders'),
    retry: false,
  });
  const buzones = useQuery({
    queryKey: ['mailSenders', clienteId],
    queryFn: () => api.get<{ mailboxes: BuzonMailway[] }>(`/mail/mailway/senders?clientId=${encodeURIComponent(clienteId)}`),
    enabled: !!clienteId,
    retry: false,
  });

  const conectar = useMutation({
    mutationFn: () => api.post<unknown>('/mail/mailway/connect', { clientId: clienteId, mailboxId: buzonId }),
    onSuccess: onDone,
    onError: (e) => toast(mensajeError(e), 'err'),
  });

  const lista = clientes.data?.clients ?? [];
  return (
    <Modal open onClose={onClose} title="Conectar Mailway">
      <div className="space-y-4">
        {clientes.isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : clientes.isError ? (
          <ErrorState compact title="No se han podido cargar los clientes" error={mensajeError(clientes.error)} onRetry={() => clientes.refetch()} />
        ) : lista.length === 0 ? (
          <EmptyState compact title="Mailway no tiene clientes" description="Crea un cliente en Mailway con un buzón y vuelve aquí." />
        ) : (
          <>
            <Field label="1. Cliente de Mailway">
              <select
                className="input"
                value={clienteId}
                onChange={(e) => {
                  setClienteId(e.target.value);
                  setBuzonId('');
                }}
              >
                <option value="">Elige un cliente…</option>
                {lista.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </Field>
            {clienteId && (
              <Field label="2. Buzón remitente" hint="Los correos se enviarán con la dirección de este buzón.">
                {buzones.isLoading ? (
                  <Skeleton className="h-9 w-full" />
                ) : buzones.isError ? (
                  <ErrorState compact title="No se han podido cargar los buzones" error={mensajeError(buzones.error)} onRetry={() => buzones.refetch()} />
                ) : (buzones.data?.mailboxes ?? []).length === 0 ? (
                  <p className="text-xs text-subtle">Este cliente no tiene buzones.</p>
                ) : (
                  <select className="input" value={buzonId} onChange={(e) => setBuzonId(e.target.value)}>
                    <option value="">Elige un buzón…</option>
                    {(buzones.data?.mailboxes ?? []).map((b) => {
                      const suspendido = b.status !== 'active';
                      return (
                        <option key={b.id} value={b.id} disabled={suspendido}>
                          {b.email}
                          {suspendido ? ` (suspendido)` : ''}
                        </option>
                      );
                    })}
                  </select>
                )}
              </Field>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => conectar.mutate()} disabled={!clienteId || !buzonId} loading={conectar.isPending}>
            Conectar
          </Button>
        </div>
      </div>
    </Modal>
  );
}
