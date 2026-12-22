import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { Field, useFlash, useToast } from '../ui';
import { Carga, Cuerpo, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

interface EstadoIaInterna {
  configurada: boolean;
  topeCents: number;
  gastoCents: number;
  modelo: string;
  disponible: boolean;
}

const euros = (cents: number) => new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(cents / 100);

/** La IA que usa la propia empresa para leer lo que contestan los clientes: con su clave y su tope, aparte del gateway. */
export function IaInterna() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [guardado, destello] = useFlash();
  const q = useQuery({ queryKey: ['ai-interna'], queryFn: () => api.get<EstadoIaInterna>('/ai/interna') });
  const e = q.data;
  const { d, set, sucio, descartar } = useBorrador(e ? { clave: '', tope: String(e.topeCents / 100) } : undefined);
  const tope = d ? Number(d.tope.replace(',', '.')) : NaN;
  const topeValido = d !== null && d.tope.trim() !== '' && Number.isFinite(tope) && tope >= 0 && tope <= 1000;

  const guardar = useMutation({
    mutationFn: async () => {
      if (!d) return;
      if (!topeValido) throw new Error('El tope al mes tiene que estar entre 0 y 1000 €.');
      const estado = await api.put<EstadoIaInterna>('/ai/interna', {
        topeCents: Math.round(tope * 100),
        // Solo viaja si se ha escrito: vacía no borra la guardada.
        ...(d.clave.trim() ? { clave: d.clave.trim() } : {}),
      });
      queryClient.setQueryData(['ai-interna'], estado);
    },
    onSuccess: () => {
      set({ clave: '' });
      destello();
      toast('IA de uso interno guardada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <Seccion
      id="ia-interna"
      titulo="IA de uso interno"
      descripcion="Lee lo que contestan los negocios y los clientes por correo: lo clasifica y prepara un borrador, que siempre revisa y envía una persona. Usa su propia clave, nunca la del gateway."
      estado={
        e
          ? !e.configurada
            ? { tone: 'neutral', label: 'Sin clave' }
            : e.disponible
              ? { tone: 'ok', label: 'Activa' }
              : { tone: 'warn', label: 'Tope alcanzado' }
          : null
      }
    >
      <Carga listo={!!e && !!d} consulta={q} alto="h-32">
        {e && d && (
          <>
            <Cuerpo>
              <Field
                label="Clave de Anthropic para uso interno"
                hint={e.configurada ? 'Ya configurada. Si se deja vacío, no cambia.' : 'Sin ella, las respuestas se leen y se contestan manualmente.'}
              >
                <input
                  className="input font-mono"
                  type="password"
                  autoComplete="off"
                  value={d.clave}
                  onChange={(ev) => set({ clave: ev.target.value })}
                  placeholder={e.configurada ? '•••••••• configurada' : 'sk-ant-…'}
                />
              </Field>
              <Field label="Tope al mes (€)" hint={`Gastado este mes: ${euros(e.gastoCents)}. Al alcanzar el tope se deja de usar hasta el mes siguiente.`}>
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
