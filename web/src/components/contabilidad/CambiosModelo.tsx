import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { fmtDate } from '../../utils';
import { Button, ConfirmModal, StatusBadge, Toggle, useToast } from '../ui';
import { Carga, Cuerpo, Seccion } from './Seccion';

/** Forma de `/api/ai/gateway/sustituciones` (ver `server/src/aisustitutos.ts`). */
interface Cambio {
  model: string;
  /** null: no lo usaba nadie y se ha dejado de ofrecer. */
  sustituto: string | null;
  estado: 'programada' | 'aplicada' | 'deshecha' | 'sin_sustituto';
  aplicarAt: number;
  aplicadaAt: number | null;
  cuentasAvisadas: number;
}
interface Cambios {
  activas: boolean;
  cambios: Cambio[];
}

const CLAVE = ['ai-sustituciones'];

function estadoDe(c: Cambio, activas: boolean): { tone: 'ok' | 'warn' | 'info' | 'neutral'; label: string } {
  if (c.estado === 'programada') return activas ? { tone: 'info', label: `El ${fmtDate(c.aplicarAt)}` } : { tone: 'neutral', label: 'En pausa' };
  if (c.estado === 'sin_sustituto') return { tone: 'warn', label: 'Sin sustituto' };
  if (c.estado === 'deshecha') return { tone: 'neutral', label: 'Deshecho' };
  return { tone: 'ok', label: c.sustituto ? 'Cambiado' : 'Retirado' };
}

/** Los modelos que retiran los proveedores y por cuál se cambian. */
export function CambiosModelo() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [deshacer, setDeshacer] = useState<Cambio | null>(null);
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<Cambios>('/ai/gateway/sustituciones') });

  const { activas = false, cambios = [] } = q.data ?? {};

  const alGuardar = (estado: Cambios) => {
    queryClient.setQueryData(CLAVE, estado);
    queryClient.invalidateQueries({ queryKey: ['ai-gateway-config'] });
  };
  const activar = useMutation({
    mutationFn: (activas: boolean) => api.put<Cambios>('/ai/gateway/sustituciones', { activas }),
    onSuccess: alGuardar,
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const volver = useMutation({
    mutationFn: (model: string) => api.post<Cambios>('/ai/gateway/sustituciones/deshacer', { model }),
    onSuccess: (estado) => {
      alGuardar(estado);
      setDeshacer(null);
      toast('Cambio deshecho', 'ok');
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      // Puede haberlo deshecho otra persona: se vuelve a leer la lista.
      setDeshacer(null);
      queryClient.invalidateQueries({ queryKey: CLAVE });
    },
  });

  return (
    <Seccion id="cambios-modelo" titulo="Cambios de modelo">
      <Carga listo={!!q.data} consulta={q} alto="h-24">
        {q.data && (
          <>
            <Cuerpo>
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-txt">Cambiar automáticamente los modelos retirados</p>
                  <p className="mt-0.5 text-xs leading-5 text-subtle">Por otro equivalente del mismo proveedor, con aviso por correo a quien lo usa.</p>
                </div>
                <Toggle checked={activas} disabled={activar.isPending} onChange={(v) => activar.mutate(v)} label="Cambiar automáticamente los modelos retirados" />
              </div>
            </Cuerpo>
            {cambios.length > 0 && (
              <ul className="divide-y divide-line border-t border-line">
                {cambios.map((c) => {
                  const e = estadoDe(c, activas);
                  const sigue = c.estado === 'deshecha' || c.estado === 'sin_sustituto';
                  return (
                    <li key={c.model} className="flex flex-col gap-2 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-5">
                      <div className="min-w-0">
                        <p className="break-words font-mono text-xs text-txt">{(!sigue && c.sustituto) || c.model}</p>
                        <p className="mt-0.5 break-words text-xs text-subtle">
                          {sigue ? (
                            'Sigue en uso'
                          ) : c.sustituto ? (
                            <>
                              En lugar de <span className="font-mono">{c.model}</span>
                            </>
                          ) : (
                            'Ya no se ofrece'
                          )}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center justify-between gap-2">
                        <StatusBadge tone={e.tone} label={e.label} />
                        {(c.estado === 'aplicada' || c.estado === 'programada') && (
                          <Button variant="ghost" size="sm" onClick={() => setDeshacer(c)} aria-label={`${c.estado === 'aplicada' ? 'Deshacer' : 'Cancelar'} el cambio de ${c.model}`}>
                            {c.estado === 'aplicada' ? 'Deshacer' : 'Cancelar'}
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </Carga>
      <ConfirmModal
        open={!!deshacer}
        onClose={() => setDeshacer(null)}
        onConfirm={() => deshacer && volver.mutate(deshacer.model)}
        title={deshacer?.estado === 'programada' ? 'Cancelar el cambio de modelo' : 'Deshacer el cambio de modelo'}
        message={
          deshacer?.estado === 'aplicada'
            ? `Se volverá a ofrecer ${deshacer.model}.${deshacer.sustituto ? ' Los servicios ya cambiados seguirán con el modelo nuevo.' : ''} Si su proveedor ya lo ha retirado, las peticiones fallarán. Este cambio no se repetirá automáticamente.`
            : `${deshacer?.model ?? ''} dejará de funcionar cuando lo retire su proveedor. Este cambio no se repetirá automáticamente.`
        }
        confirmLabel={deshacer?.estado === 'programada' ? 'Cancelar el cambio' : 'Deshacer'}
        cancelLabel={deshacer?.estado === 'programada' ? 'Volver' : undefined}
        confirmVariant="primary"
        loading={volver.isPending}
      />
    </Seccion>
  );
}
