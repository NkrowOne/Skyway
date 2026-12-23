import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { Eye, Paperclip, Send } from 'lucide-react';
import { api, ApiError } from '../api';
import type { CorreoPreparado, CorreoPreparadoCompleto } from '../plataforma';
import { fmtDateTime } from '../utils';
import { Button, ErrorState, Modal, Skeleton, StatusBadge, useToast } from './ui';

const ESTADO: Record<CorreoPreparado['estado'], { tone: 'ok' | 'warn' | 'err' | 'neutral'; label: string }> = {
  borrador: { tone: 'warn', label: 'Pendiente de enviar' },
  enviando: { tone: 'warn', label: 'Envío sin confirmar' },
  enviado: { tone: 'ok', label: 'Enviado' },
  fallido: { tone: 'err', label: 'No enviado' },
  descartado: { tone: 'neutral', label: 'Descartado' },
};

const LISTA_KEY = ['correosPreparados'];
const PARAM = 'correo';
const mensaje = (e: unknown): string => (e instanceof ApiError || e instanceof Error ? e.message : 'Ha ocurrido un error inesperado.');

/** Correos sueltos pendientes de revisión y los últimos enviados. `?correo=<id>` abre uno. Sin ninguno, no ocupa sitio. */
export default function CorreosPreparados() {
  const [params, setParams] = useSearchParams();
  const abierto = params.get(PARAM);
  const lista = useQuery({ queryKey: LISTA_KEY, queryFn: () => api.get<{ items: CorreoPreparado[] }>('/mail/preparados') });
  const items = lista.data?.items ?? [];

  const abrir = (id: string | null) =>
    setParams(
      (p) => {
        if (id) p.set(PARAM, id);
        else p.delete(PARAM);
        // La dirección pierde el ancla al cambiar: sin esto, Ajustes volvería a su primera pestaña.
        p.set('tab', 'correo');
        return p;
      },
      { replace: true, preventScrollReset: true },
    );

  return (
    <>
      {lista.isError ? (
        <ErrorState compact title="No se han podido cargar los correos preparados" error={lista.error} onRetry={() => lista.refetch()} />
      ) : (
        items.length > 0 && (
          <div>
            <h3 className="mb-2 text-sm font-semibold text-txt">Correos preparados</h3>
            <ul className="divide-y divide-line rounded-lg border border-line">
              {items.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5 text-xs">
                  <div className="min-w-0 flex-1 basis-60">
                    <p className="truncate font-medium text-txt" title={c.para}>{c.para}</p>
                    <p className="tnum text-subtle">{fmtDateTime(c.enviadoAt ?? c.creadoAt)}</p>
                  </div>
                  <StatusBadge tone={ESTADO[c.estado].tone} label={ESTADO[c.estado].label} />
                  {c.disponible && (
                    <Button variant="secondary" size="sm" onClick={() => abrir(c.id)}>
                      <Eye size={13} /> {c.estado === 'borrador' ? 'Revisar' : 'Ver'}
                    </Button>
                  )}
                  {c.error && <p className="w-full break-words text-err">{c.error}</p>}
                </li>
              ))}
            </ul>
          </div>
        )
      )}
      {abierto && <RevisarCorreo key={abierto} id={abierto} onClose={() => abrir(null)} />}
    </>
  );
}

function RevisarCorreo({ id, onClose }: { id: string; onClose: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [fallo, setFallo] = useState<string | null>(null);
  const ruta = `/mail/preparados/${encodeURIComponent(id)}`;
  // Se envía lo que se está viendo: sin recargas automáticas mientras está abierto.
  const correo = useQuery({ queryKey: [...LISTA_KEY, id], queryFn: () => api.get<CorreoPreparadoCompleto>(ruta), retry: false, staleTime: Infinity, gcTime: 0 });
  const c = correo.data;

  const refrescar = () => {
    queryClient.invalidateQueries({ queryKey: LISTA_KEY, exact: true });
    queryClient.invalidateQueries({ queryKey: ['mailLog'] });
  };
  const enviar = useMutation({
    mutationFn: (huella: string) => api.post<CorreoPreparado>(`${ruta}/enviar`, { huella }),
    onSuccess: (r) => {
      refrescar();
      toast(r.estado === 'enviado' ? `Correo enviado a ${r.para}.` : 'No se ha podido enviar el correo.', r.estado === 'enviado' ? 'ok' : 'err');
      onClose();
    },
    onError: (e) => {
      refrescar();
      setFallo(mensaje(e));
    },
  });
  const descartar = useMutation({
    mutationFn: () => api.del<CorreoPreparado>(ruta),
    onSuccess: () => {
      refrescar();
      toast('Correo descartado.', 'ok');
      onClose();
    },
    onError: (e) => setFallo(mensaje(e)),
  });
  const ocupado = enviar.isPending || descartar.isPending;

  return (
    <Modal open wide onClose={onClose} title="Revisión del correo">
      {correo.isLoading ? (
        <Skeleton className="h-80 w-full" />
      ) : !c ? (
        <ErrorState compact title="No se ha podido abrir el correo" error={mensaje(correo.error)} onRetry={() => correo.refetch()} />
      ) : (
        <div className="space-y-4">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
            <dt className="text-subtle">De</dt>
            <dd className="break-words text-txt">{c.de}</dd>
            <dt className="text-subtle">Para</dt>
            <dd className="break-words font-medium text-txt">{c.para}</dd>
            <dt className="text-subtle">Asunto</dt>
            <dd className="break-words text-txt">{c.asunto}</dd>
            {c.adjunto && (
              <>
                <dt className="text-subtle">Adjunto</dt>
                <dd className="min-w-0">
                  <a href={`/api${ruta}/pdf`} className="inline-flex max-w-full items-center gap-1.5 break-words text-acc-soft underline-offset-2 hover:underline">
                    <Paperclip size={13} className="shrink-0" /> {c.adjunto.nombre}
                  </a>
                </dd>
              </>
            )}
          </dl>
          {/* Aislado: sin programas, sin formularios y sin acceso al panel. */}
          <iframe title="Vista previa del correo" sandbox="" srcDoc={c.html} className="h-[52vh] w-full rounded-lg border border-line bg-white" />
          <p aria-live="polite" className={fallo ? 'text-sm text-err' : 'sr-only'}>{fallo}</p>
          {c.estado === 'borrador' ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button variant="ghost" onClick={() => descartar.mutate()} loading={descartar.isPending} disabled={ocupado}>
                Descartar
              </Button>
              <Button onClick={() => enviar.mutate(c.huella)} loading={enviar.isPending} disabled={ocupado}>
                <Send size={14} /> Enviar correo
              </Button>
            </div>
          ) : (
            <StatusBadge pill tone={ESTADO[c.estado].tone} label={ESTADO[c.estado].label} />
          )}
        </div>
      )}
    </Modal>
  );
}
