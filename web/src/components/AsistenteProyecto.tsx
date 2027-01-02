import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { fmtMoney } from '../utils';
import { Button, ErrorState, Field, Skeleton, StatusBadge, useToast } from './ui';

const NUM = new Intl.NumberFormat('es-ES');

interface Vista {
  encendido: boolean;
  asistente: {
    activo: boolean;
    mes: string;
    incluidas: number;
    precioCents: number;
    tope: number;
    topes: { conversaciones: number; maxCents: number }[];
    contadas: number;
    adicionales: number;
    adicionalesCents: number;
    detenido: boolean;
    dias: { dia: string; contadas: number; dobles: number; sinContar: Record<string, number> }[];
    meses: { mes: string; contadas: number; adicionales: number; cobradas: number; importeCents: number; sinCobro: string | null }[];
  } | null;
}

const SIN_COBRO: Record<string, string> = {
  apagado: 'Servicio desactivado',
  sin_aviso: 'Aviso del 80 % sin enviar',
  sin_cuenta: 'Cuenta eliminada',
};

const mesLegible = (mes: string) => new Intl.DateTimeFormat('es-ES', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${mes}-01T12:00:00Z`));

/**
 * Asistente con IA de la web del proyecto: conversaciones del mes, máximo elegido y
 * meses cerrados. El propietario lo consulta; la administración lo activa y lo cambia.
 */
export default function AsistenteProyecto({ projectId, isAdmin }: { projectId: string; isAdmin: boolean }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const clave = ['asistente', projectId];
  const url = `/projects/${projectId}/asistente`;
  const q = useQuery({ queryKey: clave, queryFn: () => api.get<Vista>(url) });
  const opciones = {
    onSuccess: (v: Vista) => {
      queryClient.setQueryData(clave, v);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  };
  const servicio = useMutation({
    mutationFn: (activo: boolean) => api.put('/asistente/ajustes', { activo }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['asistente'] }),
    onError: opciones.onError,
  });
  const activar = useMutation({ mutationFn: () => api.post<Vista>(url, {}), ...opciones });
  const desactivar = useMutation({ mutationFn: () => api.del<Vista>(url), ...opciones });
  const tope = useMutation({ mutationFn: (conversaciones: number) => api.put<Vista>(`${url}/tope`, { conversaciones }), ...opciones });

  if (q.isLoading) return <Skeleton className="h-20 w-full" />;
  if (q.isError || !q.data) return <ErrorState title="No se ha podido cargar el asistente" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />;
  const { encendido, asistente: a } = q.data;
  if (!a && !isAdmin) return null;
  const sinContar = a ? a.dias.reduce((s, d) => s + Object.values(d.sinContar).reduce((x, y) => x + y, 0), 0) : 0;

  return (
    <section>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">Asistente con IA</h3>
        {a && <StatusBadge size="sm" tone={a.activo ? 'ok' : 'neutral'} label={a.activo ? 'Activo' : 'Inactivo'} />}
        {a?.detenido && <StatusBadge size="sm" tone="warn" label="Máximo alcanzado" />}
      </div>
      <p className="mt-0.5 text-xs text-subtle">
        {encendido
          ? 'Recuento de las conversaciones de la web, con avisos al cliente y conversaciones adicionales en la factura del mes siguiente.'
          : 'El servicio está desactivado en todo Skyway: no se activan asistentes, no se envían avisos y no se cobran conversaciones adicionales.'}
      </p>

      {a && (
        <>
          <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-micro uppercase tracking-wide text-subtle">Conversaciones de {mesLegible(a.mes)}</dt>
              <dd className="tnum">{NUM.format(a.contadas)} / {NUM.format(a.tope)}</dd>
            </div>
            <div>
              <dt className="text-micro uppercase tracking-wide text-subtle">Adicionales, sin IVA</dt>
              <dd className="tnum">{NUM.format(a.adicionales)} · {fmtMoney(a.adicionalesCents, 'EUR')}</dd>
            </div>
            <div>
              <dt className="text-micro uppercase tracking-wide text-subtle">Sin contar</dt>
              <dd className="tnum">{NUM.format(sinContar)}</dd>
            </div>
          </dl>
          {isAdmin && a.activo && (
            <div className="mt-3 max-w-xs">
              <Field label="Máximo de conversaciones al mes">
                <select className="input" value={a.tope} disabled={tope.isPending} onChange={(e) => tope.mutate(Number(e.target.value))}>
                  {a.topes.map((t) => (
                    <option key={t.conversaciones} value={t.conversaciones} disabled={!encendido && t.conversaciones > a.tope}>
                      {NUM.format(t.conversaciones)} · hasta {fmtMoney(t.maxCents, 'EUR')} + IVA
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          )}
          {a.meses.length > 0 && (
            <ul className="mt-3 flex flex-col divide-y divide-line rounded-lg border border-line">
              {a.meses.slice(0, 12).map((m) => (
                <li key={m.mes} className="flex flex-wrap items-center gap-x-4 gap-y-0.5 px-3 py-2 text-sm">
                  <span className="min-w-0 flex-1">{mesLegible(m.mes)}</span>
                  <span className="tnum text-subtle">{NUM.format(m.contadas)} conversaciones</span>
                  <span className="tnum">{fmtMoney(m.importeCents, 'EUR')}</span>
                  {m.sinCobro && <StatusBadge size="sm" tone="warn" label={SIN_COBRO[m.sinCobro] ?? m.sinCobro} />}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {isAdmin && (
        <div className="mt-3 flex flex-wrap gap-2">
          {a?.activo ? (
            <Button size="sm" variant="outline" onClick={() => desactivar.mutate()} loading={desactivar.isPending}>Desactivar el asistente</Button>
          ) : (
            encendido && <Button size="sm" variant="outline" onClick={() => activar.mutate()} loading={activar.isPending}>Activar el asistente</Button>
          )}
          <Button size="sm" variant="outline" onClick={() => servicio.mutate(!encendido)} loading={servicio.isPending}>
            {encendido ? 'Desactivar el servicio en Skyway' : 'Activar el servicio en Skyway'}
          </Button>
        </div>
      )}
    </section>
  );
}
