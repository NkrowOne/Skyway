import { useEffect, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Send, TriangleAlert } from 'lucide-react';
import { ApiError, api } from '../../api';
import { useDebounced } from '../../hooks';
import { cx } from '../../utils';
import { Buscador } from '../listas';
import { Button, ErrorState, Field, Modal, Skeleton, StatusBadge, useToast } from '../ui';
import { Avatar } from './Bandeja';
import { cuando, quienEs, type Conversacion } from './datos';

interface Datos {
  /** `impedimento`: por qué no se le puede escribir primero; null si se puede. */
  destinatarios: (Conversacion & { impedimento: string | null })[];
  plantillas: { clave: string; titulo: string; texto: string }[];
  quedanHoy: number;
}

/** Escribir primero a un cliente: solo a quien acepta los avisos y con un texto de la lista. */
export function MensajeNuevo({ open, onClose, onEnviado }: { open: boolean; onClose: () => void; onEnviado: (conversacionId: string) => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [texto, setTexto] = useState('');
  const [elegido, setElegido] = useState<string | null>(null);
  const [plantilla, setPlantilla] = useState('');
  // El mismo mientras no cambie el mensaje: si la respuesta se pierde, repetirlo no lo envía dos veces.
  const [envio, setEnvio] = useState('');
  const buscar = useDebounced(texto.trim(), 300);

  useEffect(() => {
    if (!open) return;
    setTexto('');
    setElegido(null);
  }, [open]);
  useEffect(() => setEnvio(crypto.randomUUID()), [open, elegido, plantilla]);

  const datos = useQuery({
    queryKey: ['whatsapp', 'mensajes-nuevos', buscar],
    queryFn: () => api.get<Datos>(`/whatsapp/mensajes-nuevos?${new URLSearchParams(buscar ? { buscar } : {})}`),
    enabled: open,
    placeholderData: keepPreviousData,
  });
  const d = datos.data;
  const destino = d?.destinatarios.find((x) => x.id === elegido && !x.impedimento);
  const mensaje = d?.plantillas.find((p) => p.clave === plantilla) ?? d?.plantillas[0];

  const enviar = useMutation({
    mutationFn: () => api.postUnaVez<{ sale: number }>('/whatsapp/mensajes-nuevos', { conversacionId: destino!.id, plantilla: mensaje!.clave }, envio),
    // Sin conexión falla en el momento: no se queda en cola para salir después.
    networkMode: 'always',
    onSuccess: (r) => {
      toast(r.sale > Date.now() + 60_000 ? `Envío previsto: ${cuando(r.sale, Date.now())}` : 'Mensaje en cola de envío', 'ok');
      void qc.invalidateQueries({ queryKey: ['whatsapp'] });
      onEnviado(destino!.id);
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      if (err instanceof ApiError) void datos.refetch();
    },
  });

  return (
    <Modal open={open} onClose={onClose} title="Mensaje nuevo" wide>
      {datos.isError && !d ? (
        <ErrorState compact error={datos.error} onRetry={() => datos.refetch()} retrying={datos.isFetching} />
      ) : (
        <div className="flex flex-col gap-4">
          <div>
            <h3 className="mb-2 text-sm font-semibold">Destinatario</h3>
            <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar un cliente" marcador="Nombre, código o teléfono" className="lg:!max-w-none" />
            <div className="mt-2 max-h-60 overflow-y-auto rounded-lg border border-line">
              {!d ? (
                <Skeleton className="m-3 h-20" />
              ) : d.destinatarios.length === 0 ? (
                <p className="px-4 py-5 text-center text-sm text-sub">{buscar ? 'Sin resultados.' : 'Aún no ha escrito ningún cliente.'}</p>
              ) : (
                <ul className="divide-y divide-line" aria-label="Clientes">
                  {d.destinatarios.map((x) => (
                    <li key={x.id}>
                      <button
                        type="button"
                        aria-pressed={elegido === x.id}
                        disabled={!!x.impedimento}
                        onClick={() => setElegido(x.id)}
                        className={cx('flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left disabled:cursor-not-allowed', elegido === x.id ? 'bg-surface2' : !x.impedimento && 'hover:bg-surface2/60')}
                      >
                        <Avatar nombre={quienEs(x)} className={elegido === x.id ? 'bg-surface' : undefined} />
                        <span className="min-w-0 flex-1">
                          <span className={cx('block truncate text-sm font-semibold', x.impedimento && 'text-sub')}>{quienEs(x)}</span>
                          <span className="block break-words text-xs text-sub">{x.impedimento ?? [x.cuenta?.codigo, x.numero].filter(Boolean).join(' · ')}</span>
                        </span>
                        {x.impedimento ? <StatusBadge tone="neutral" label="No disponible" /> : elegido === x.id && <StatusBadge tone="ok" label="Elegido" />}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {d && mensaje && (
            <div className="flex flex-col gap-2">
              <Field label="Mensaje">
                <select className="input" value={mensaje.clave} onChange={(e) => setPlantilla(e.target.value)}>
                  {d.plantillas.map((p) => (
                    <option key={p.clave} value={p.clave}>
                      {p.titulo}
                    </option>
                  ))}
                </select>
              </Field>
              <p className="ml-auto max-w-[85%] rounded-xl rounded-br-sm bg-acc px-3.5 py-2 text-base text-bg">{mensaje.texto}</p>
            </div>
          )}

          {destino && !destino.enVentana && (
            <p className="flex items-start gap-2 rounded-lg bg-warn-fondo px-3 py-2 text-sm text-warn" role="status">
              <TriangleAlert size={14} className="mt-0.5 shrink-0 text-warn-vivo" aria-hidden />
              Este mensaje tiene coste: han pasado más de 24 horas desde el último mensaje del cliente y WhatsApp lo envía con una plantilla.
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2">
            {d && <span className="mr-auto text-xs text-sub">{d.quedanHoy === 0 ? 'Se ha alcanzado el máximo de mensajes nuevos de hoy.' : `Mensajes nuevos disponibles hoy: ${d.quedanHoy}`}</span>}
            <Button variant="ghost" onClick={onClose}>
              Cancelar
            </Button>
            <Button onClick={() => enviar.mutate()} loading={enviar.isPending} disabled={!destino || !mensaje || d?.quedanHoy === 0}>
              <Send size={14} /> Enviar
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
