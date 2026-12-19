import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { fmtDateTime } from '../../utils';
import { Button, Skeleton, Toggle, useToast } from '../ui';
import { ResumenDiario, useResumenDiario } from './tipos';

const HORAS = Array.from({ length: 24 }, (_, h) => h);

/**
 * Ajuste del resumen diario: encendido de fábrica, con la hora a elegir y un
 * envío de prueba. Vive en Alertas porque es otro aviso que sale del panel,
 * como Discord o Telegram.
 */
export function ResumenDiarioAjuste() {
  const q = useResumenDiario(true);
  const queryClient = useQueryClient();
  const toast = useToast();
  const r = q.data?.resumen;

  const guardar = useMutation({
    mutationFn: (patch: Partial<Pick<ResumenDiario, 'activado' | 'hora'>>) => api.put<{ resumen: ResumenDiario }>('/pendientes/resumen', patch),
    onSuccess: (data) => {
      queryClient.setQueryData(['pendientes-resumen'], data);
      toast(data.resumen.activado ? `Resumen diario a las ${data.resumen.hora}:00` : 'Resumen diario desactivado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const enviar = useMutation({
    mutationFn: () => api.post<{ enviado: boolean; asuntos?: number; destino?: string; mensaje?: string }>('/pendientes/resumen/enviar', {}),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['pendientes-resumen'] });
      toast(data.enviado ? `Resumen enviado a ${data.destino}` : (data.mensaje ?? 'No hay asuntos pendientes que enviar.'), data.enviado ? 'ok' : 'info');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (q.isError) return null; // sin el ajuste, la página de alertas sigue sirviendo
  if (!r) return <Skeleton className="h-[76px] w-full rounded-xl" />;

  const puede = r.correoListo && !!r.destino;
  return (
    <section aria-labelledby="resumen-diario-titulo" className="card px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 id="resumen-diario-titulo" className="text-sm font-semibold text-txt">
            Resumen diario por correo
          </h2>
          <p className="mt-0.5 break-words text-xs leading-relaxed text-sub">
            {!puede ? (
              <>
                {r.correoListo ? 'Falta el correo donde recibir los avisos.' : 'Falta configurar el correo saliente.'}{' '}
                <Link to={r.correoListo ? '/accounting?tab=ajustes#empresa' : '/settings#correo'} className="tap font-medium text-acc-soft hover:underline">
                  {r.correoListo ? 'Añadirlo en Contabilidad' : 'Configurar el correo'}
                </Link>
              </>
            ) : (
              <>
                Se envía a {r.destino} una vez al día, solo si hay asuntos pendientes, con los más urgentes.
                {r.ultimoEnvio ? ` Último envío: ${fmtDateTime(r.ultimoEnvio)}.` : ''}
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-sub">
            Hora
            <select
              className="input h-8 w-[92px] py-0 text-xs max-sm:h-10"
              value={r.hora}
              disabled={!r.activado || guardar.isPending}
              onChange={(e) => guardar.mutate({ hora: Number(e.target.value) })}
              aria-label="Hora del resumen diario (hora del servidor)"
              title="Hora del servidor"
            >
              {HORAS.map((h) => (
                <option key={h} value={h}>
                  {h}:00
                </option>
              ))}
            </select>
          </label>
          <Button size="sm" variant="secondary" className="max-sm:h-10" onClick={() => enviar.mutate()} loading={enviar.isPending} disabled={!puede}>
            Enviar ahora
          </Button>
          <Toggle checked={r.activado} onChange={(v) => guardar.mutate({ activado: v })} disabled={guardar.isPending} label="Resumen diario por correo" />
        </div>
      </div>
    </section>
  );
}
