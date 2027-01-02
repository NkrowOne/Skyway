import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { cx, fmtDate, fmtMoney } from '../../utils';
import { Button, ConfirmModal, ErrorState, Field, Modal, Section, Skeleton, useToast } from '../ui';

interface MesDeMinutos {
  mes: string;
  incluidos: number;
  gastados: number;
  sinCobro: number;
  deMas: number;
  tramosCobrados: number;
  tramosPorCobrar: number;
}
interface Apunte {
  id: string;
  concepto: 'cambio' | 'soporte';
  quien: 'agente' | 'persona';
  minutos: number;
  motivo: 'fallo' | 'duda' | null;
  detalle: string;
  created_at: number;
}
interface Minutos {
  moneda: string;
  tramoMinutos: number;
  /** Precio de un tramo sin IVA; null sin hora de cambios en el catálogo. */
  tramoCents: number | null;
  meses: MesDeMinutos[];
  apuntes: Apunte[];
}

type Tipo = 'cambio' | 'soporte' | 'fallo' | 'duda';
const TIPOS: { key: Tipo; label: string }[] = [
  { key: 'cambio', label: 'Cambio' },
  { key: 'soporte', label: 'Soporte' },
  { key: 'fallo', label: 'Error de Nubimio (sin cobro)' },
  { key: 'duda', label: 'Duda por correo (sin cobro)' },
];
const ETIQUETA: Record<Tipo, string> = { cambio: 'Cambio', soporte: 'Soporte', fallo: 'Error de Nubimio', duda: 'Duda' };
const VISIBLES = 5;

const nombreMes = (mes: string): string => {
  const [anio, m] = mes.split('-').map(Number);
  const t = new Intl.DateTimeFormat('es-ES', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(anio, m - 1, 1));
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const hoyMadrid = (): string => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' }).format(Date.now());

function Cifra({ label, valor, detalle, aviso }: { label: string; valor: string; detalle?: string; aviso?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-subtle">{label}</p>
      <p className={cx('tnum mt-0.5 text-lg font-semibold', aviso ? 'text-warn' : 'text-txt')}>{valor}</p>
      {detalle && <p className="tnum text-xs text-subtle">{detalle}</p>}
    </div>
  );
}

/**
 * Minutos de cambios y soporte de la cuenta: incluidos en sus cuotas, gastados
 * y por cobrar, mes a mes. El pago único lo crea siempre una persona, que confirma
 * que el cliente conocía el precio antes de empezar.
 */
export function MinutosCuenta({ workspaceId }: { workspaceId: string }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const clave = ['ws-minutos', workspaceId];
  const q = useQuery({ queryKey: clave, queryFn: () => api.get<Minutos>(`/workspaces/${workspaceId}/minutos`) });
  const [anotar, setAnotar] = useState(false);
  const [cobrar, setCobrar] = useState<MesDeMinutos | null>(null);
  const [eliminar, setEliminar] = useState<Apunte | null>(null);
  const [todos, setTodos] = useState(false);

  const crearCargo = useMutation({
    mutationFn: (mes: string) => api.post<Minutos>(`/workspaces/${workspaceId}/minutos/cargo`, { mes, precioAvisado: true }),
    onSuccess: (r) => {
      queryClient.setQueryData(clave, r);
      queryClient.invalidateQueries({ queryKey: ['ws-subs', workspaceId] });
      setCobrar(null);
      toast('Pago único añadido a la próxima factura', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const borrar = useMutation({
    mutationFn: (id: string) => api.del<Minutos>(`/workspaces/${workspaceId}/minutos/${id}`),
    onSuccess: (r) => {
      queryClient.setQueryData(clave, r);
      setEliminar(null);
      toast('Anotación eliminada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const d = q.data;
  const importe = (m: MesDeMinutos): string | undefined => (d?.tramoCents == null || m.tramosPorCobrar === 0 ? undefined : `${fmtMoney(m.tramosPorCobrar * d.tramoCents, d.moneda)} + IVA`);
  const enPagos = (m: MesDeMinutos): string => `${m.tramosCobrados * (d?.tramoMinutos ?? 30)} min en pagos únicos`;
  const actual = d?.meses[0];
  // Los meses anteriores solo ocupan sitio si tuvieron trabajo.
  const anteriores = d?.meses.slice(1).filter((m) => m.gastados > 0 || m.sinCobro > 0) ?? [];
  const apuntes = todos ? (d?.apuntes ?? []) : (d?.apuntes ?? []).slice(0, VISIBLES);

  const botonCobrar = (m: MesDeMinutos) =>
    m.tramosPorCobrar > 0 && d?.tramoCents != null ? (
      <Button size="sm" variant="secondary" onClick={() => setCobrar(m)}>
        Crear pago único
      </Button>
    ) : null;

  return (
    <Section
      title="Minutos de cambios y soporte"
      description={d && actual ? `${nombreMes(actual.mes)} · Cobro en tramos de ${d.tramoMinutos} min` : undefined}
      actions={
        d && (
          <Button size="sm" variant="secondary" onClick={() => setAnotar(true)}>
            <Plus size={13} /> Registrar minutos
          </Button>
        )
      }
    >
      {q.isLoading ? (
        <Skeleton className="m-4 h-16" />
      ) : q.isError || !d || !actual ? (
        <ErrorState compact title="No se han podido cargar los minutos" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : (
        <>
          <div className="flex items-end justify-between gap-4 p-4 max-sm:flex-col max-sm:items-stretch">
            <div className="grid min-w-0 flex-1 grid-cols-3 gap-4">
              <Cifra label="Incluidos" valor={`${actual.incluidos} min`} />
              <Cifra label="Utilizados" valor={`${actual.gastados} min`} detalle={actual.sinCobro > 0 ? `${actual.sinCobro} min sin cobro` : undefined} />
              <Cifra label="Por cobrar" valor={`${actual.tramosPorCobrar * d.tramoMinutos} min`} detalle={[importe(actual), actual.tramosCobrados > 0 && enPagos(actual)].filter(Boolean).join(' · ') || undefined} aviso={actual.tramosPorCobrar > 0} />
            </div>
            {botonCobrar(actual)}
          </div>
          {d.tramoCents == null && d.meses.some((m) => m.tramosPorCobrar > 0) && (
            <p className="border-t border-line px-4 py-2.5 text-xs text-warn">Falta el precio de la hora de cambios. Indica 60 minutos en su producto de pago único del catálogo.</p>
          )}
          {anteriores.length > 0 && (
            <ul className="border-t border-line">
              {anteriores.map((m, i) => (
                <li key={m.mes} className={cx('flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 text-xs', i > 0 && 'border-t border-line')}>
                  <span className="font-medium text-txt">{nombreMes(m.mes)}</span>
                  <span className="flex flex-wrap items-center gap-3">
                    <span className="tnum text-sub">
                      {m.gastados} min utilizados{m.incluidos > 0 && `, ${m.incluidos} incluidos`}
                      {m.tramosPorCobrar > 0 && ` · por cobrar ${m.tramosPorCobrar * d.tramoMinutos} min, en tramos de ${d.tramoMinutos}${importe(m) ? ` (${importe(m)})` : ''}`}
                      {m.tramosCobrados > 0 && ` · ${enPagos(m)}`}
                    </span>
                    {botonCobrar(m)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {apuntes.length > 0 && (
            <ul className="border-t border-line">
              {apuntes.map((a, i) => (
                <li key={a.id} className={cx('flex items-center gap-3 px-4 py-2 text-xs', i > 0 && 'border-t border-line')}>
                  <span className="min-w-0 flex-1 break-words text-sub">
                    <span className="font-medium text-txt">{ETIQUETA[a.motivo ?? a.concepto]}</span>
                    {a.detalle && ` · ${a.detalle}`}
                    <span className="tnum block text-subtle">
                      {fmtDate(a.created_at)} · {a.quien === 'agente' ? 'Agente' : 'Persona'}
                    </span>
                  </span>
                  <span className="tnum shrink-0 font-medium text-txt">{a.minutos} min</span>
                  <button onClick={() => setEliminar(a)} className="shrink-0 rounded-md p-1.5 text-subtle hover:bg-err/[.12] hover:text-err max-sm:-mr-2 max-sm:p-[0.9375rem]" title="Eliminar anotación" aria-label="Eliminar anotación">
                    <Trash2 size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {d.apuntes.length > VISIBLES && (
            <div className="border-t border-line px-4 py-2">
              <button type="button" onClick={() => setTodos((v) => !v)} className="text-xs font-medium text-acc-soft hover:underline max-sm:py-2">
                {todos ? 'Ver menos' : `Ver las ${d.apuntes.length} anotaciones`}
              </button>
            </div>
          )}
        </>
      )}

      {anotar && (
        <AnotarMinutos
          workspaceId={workspaceId}
          onClose={() => setAnotar(false)}
          onSaved={(r) => {
            queryClient.setQueryData(clave, r);
            setAnotar(false);
          }}
        />
      )}
      <ConfirmModal
        open={!!cobrar}
        onClose={() => setCobrar(null)}
        onConfirm={() => cobrar && crearCargo.mutate(cobrar.mes)}
        title="Crear el pago único"
        message={
          cobrar
            ? `Exceso de ${nombreMes(cobrar.mes).toLowerCase()}: ${cobrar.deMas} min${cobrar.tramosCobrados > 0 ? ` (${enPagos(cobrar)})` : ''}. Se cobran ${cobrar.tramosPorCobrar * (d?.tramoMinutos ?? 30)} min, en tramos de ${d?.tramoMinutos ?? 30}: ${importe(cobrar) ?? ''}. El importe se añade a la próxima factura. Confirma que el cliente conocía el precio antes de empezar el trabajo.`
            : ''
        }
        confirmLabel="Confirmar y crear pago único"
        confirmVariant="primary"
        loading={crearCargo.isPending}
      />
      <ConfirmModal
        open={!!eliminar}
        onClose={() => setEliminar(null)}
        onConfirm={() => eliminar && borrar.mutate(eliminar.id)}
        title="Eliminar anotación"
        message={eliminar ? `Los ${eliminar.minutos} minutos del ${fmtDate(eliminar.created_at)} dejarán de contar.` : ''}
        loading={borrar.isPending}
      />
    </Section>
  );
}

function AnotarMinutos({ workspaceId, onClose, onSaved }: { workspaceId: string; onClose: () => void; onSaved: (r: Minutos) => void }) {
  const toast = useToast();
  const [tipo, setTipo] = useState<Tipo>('cambio');
  const [minutos, setMinutos] = useState('');
  const [detalle, setDetalle] = useState('');
  const [dia, setDia] = useState(hoyMadrid);
  // Una por formulario abierto: una segunda pulsación o un reintento no suma dos veces.
  const [referencia] = useState(() => `ficha-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
  const n = Math.trunc(Number(minutos) || 0);
  const valido = n >= 1 && n <= 1440 && !!dia;

  const guardar = useMutation({
    mutationFn: () =>
      api.post<Minutos>(`/workspaces/${workspaceId}/minutos`, {
        concepto: tipo === 'cambio' || tipo === 'fallo' ? 'cambio' : 'soporte',
        motivo: tipo === 'fallo' || tipo === 'duda' ? tipo : null,
        minutos: n,
        detalle: detalle.trim(),
        ...(dia === hoyMadrid() ? {} : { dia }),
        referencia,
      }),
    onSuccess: (r) => {
      toast('Minutos anotados', 'ok');
      onSaved(r);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <Modal open onClose={onClose} title="Registrar minutos" dirty={!!minutos || !!detalle}>
      <form
        className="flex flex-col gap-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (valido && !guardar.isPending) guardar.mutate();
        }}
      >
        <Field label="Tipo">
          <select className="input" value={tipo} onChange={(e) => setTipo(e.target.value as Tipo)}>
            {TIPOS.map((t) => (
              <option key={t.key} value={t.key}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Minutos">
            <input className="input tnum" type="number" inputMode="numeric" min={1} max={1440} step={1} value={minutos} onChange={(e) => setMinutos(e.target.value)} autoFocus />
          </Field>
          <Field label="Día">
            <input className="input tnum" type="date" max={hoyMadrid()} value={dia} onChange={(e) => setDia(e.target.value)} />
          </Field>
        </div>
        <Field label="Trabajo realizado" hint="Opcional. Sin nombres ni datos personales">
          <input className="input" maxLength={120} value={detalle} onChange={(e) => setDetalle(e.target.value)} placeholder="Ej.: Cambio de horario en la portada" />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="submit" loading={guardar.isPending} disabled={!valido}>
            Anotar
          </Button>
        </div>
      </form>
    </Modal>
  );
}
