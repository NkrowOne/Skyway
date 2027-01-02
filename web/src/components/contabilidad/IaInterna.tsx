import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { Tone, fmtMoney } from '../../utils';
import { Field, useFlash, useToast } from '../ui';
import { Carga, Cuerpo, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

type Motivo = 'sin_clave' | 'clave_cambiada' | 'tope' | 'tope_total';

/** Forma de `/api/ai/interna` (ver `server/src/iainterna.ts`). */
interface EstadoIaInterna {
  /** La clave que usa: la suya, la de los clientes o ninguna. */
  origen: 'propia' | 'clientes' | null;
  /** La IA de los clientes tiene clave de Anthropic: se puede elegir. */
  claveDeClientes: boolean;
  topeCents: number;
  gastoCents: number;
  /** Por qué está detenida; null si funciona. */
  motivo: Motivo | null;
}

const PARADA: Record<Motivo, { tone: Tone; label: string }> = {
  sin_clave: { tone: 'neutral', label: 'Sin clave' },
  clave_cambiada: { tone: 'warn', label: 'La clave ha cambiado' },
  tope: { tone: 'warn', label: 'Tope alcanzado' },
  tope_total: { tone: 'warn', label: 'Tope total alcanzado' },
};

/** La IA que usa la propia empresa para leer lo que contestan los clientes, con su clave o con la de ellos. */
export function IaInterna() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [guardado, destello] = useFlash();
  const q = useQuery({ queryKey: ['ai-interna'], queryFn: () => api.get<EstadoIaInterna>('/ai/interna') });
  const e = q.data;
  const { d, set, sucio, descartar } = useBorrador(e ? { clave: '', compartida: e.origen === 'clientes', tope: String(e.topeCents / 100) } : undefined);
  const tope = d ? Number(d.tope.replace(',', '.')) : NaN;
  const topeValido = d !== null && d.tope.trim() !== '' && Number.isFinite(tope) && tope >= 0 && tope <= 1000;

  const guardar = useMutation({
    mutationFn: async () => {
      if (!d || !e) return;
      if (!topeValido) throw new Error('El tope al mes tiene que estar entre 0 y 1000 €.');
      const cambia = d.compartida !== (e.origen === 'clientes');
      const estado = await api.put<EstadoIaInterna>('/ai/interna', {
        topeCents: Math.round(tope * 100),
        ...(cambia ? { compartida: d.compartida } : {}),
        // La clave solo viaja si se ha escrito: vacía no borra la guardada. Al elegir la de los clientes, la propia se elimina.
        ...(d.compartida ? (e.origen === 'propia' ? { clave: '' } : {}) : d.clave.trim() ? { clave: d.clave.trim() } : {}),
      });
      queryClient.setQueryData(['ai-interna'], estado);
      queryClient.invalidateQueries({ queryKey: ['conexiones'] });
    },
    onSuccess: () => {
      set({ clave: '' });
      destello();
      toast('IA interna guardada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <Seccion
      id="ia-interna"
      titulo="IA interna"
      descripcion="Resume las respuestas de los clientes y prepara un borrador. Lo revisa y lo envía una persona."
      estado={e ? (e.motivo ? PARADA[e.motivo] : { tone: 'ok', label: 'Activa' }) : null}
    >
      <Carga listo={!!e && !!d} consulta={q} alto="h-32">
        {e && d && (
          <>
            <Cuerpo>
              <label className="flex items-start gap-2.5">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0 accent-acc"
                  checked={d.compartida}
                  disabled={!d.compartida && !e.claveDeClientes}
                  onChange={(ev) => set({ compartida: ev.target.checked, clave: '' })}
                />
                <span className="min-w-0">
                  <span className="block text-sm text-txt">Usar la misma clave que la IA de los clientes</span>
                  <span className="mt-0.5 block text-xs leading-5 text-subtle">
                    {e.claveDeClientes || d.compartida
                      ? 'El gasto se cuenta aparte y se detiene al llegar al tope mensual. No usa el crédito incluido en el plan Max.'
                      : 'La IA de los clientes no tiene clave de Anthropic.'}
                    {d.compartida && e.origen === 'propia' && ' Al guardar, la clave propia se elimina.'}
                  </span>
                </span>
              </label>
              {!d.compartida && (
                <Field label="Clave propia de Anthropic" hint={e.origen === 'propia' ? 'Ya configurada. Si se deja vacío, no cambia.' : undefined}>
                  <input
                    className="input font-mono"
                    type="password"
                    autoComplete="off"
                    value={d.clave}
                    onChange={(ev) => set({ clave: ev.target.value })}
                    placeholder={e.origen === 'propia' ? '•••••••• configurada' : 'sk-ant-…'}
                  />
                </Field>
              )}
              <Field label="Tope al mes (€)" hint={`Coste acumulado este mes: ${fmtMoney(e.gastoCents, 'EUR')}.`}>
                <input className="input" inputMode="decimal" value={d.tope} onChange={(ev) => set({ tope: ev.target.value })} />
              </Field>
            </Cuerpo>
            <PieGuardar sucio={sucio} guardando={guardar.isPending} guardado={guardado} onGuardar={() => guardar.mutate()} onDescartar={descartar} />
          </>
        )}
      </Carga>
    </Seccion>
  );
}
