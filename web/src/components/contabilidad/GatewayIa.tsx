import { Link } from 'react-router-dom';
import { useMutation, useQueryClient, UseQueryResult } from '@tanstack/react-query';
import { api } from '../../api';
import { AiGatewayConfig } from '../../types';
import { Field, Toggle, useFlash, useToast } from '../ui';
import { Carga, Cuerpo, ENLACE_TEXTO, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

interface Borrador {
  /** Clave nueva de Gemini; vacía significa «no cambiar la guardada». */
  clave: string;
  modelos: string;
  explicar: boolean;
  modeloExplicar: string;
}

/** Gateway de IA: la clave de Gemini del operador, los modelos que se ofrecen y la explicación de fallos. */
export function GatewayIa({ q }: { q: UseQueryResult<AiGatewayConfig> }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [guardado, destello] = useFlash();
  const c = q.data;
  const { d, set, sucio, descartar } = useBorrador<Borrador>(
    c ? { clave: '', modelos: c.allowedModels.join(', '), explicar: c.explainEnabled, modeloExplicar: c.explainModel } : undefined,
  );

  const guardar = useMutation({
    mutationFn: async () => {
      if (!d) return;
      const cuerpo: Record<string, unknown> = {
        allowedModels: d.modelos.split(',').map((m) => m.trim()).filter(Boolean),
        explainEnabled: d.explicar,
        explainModel: d.modeloExplicar.trim(),
      };
      // La clave solo viaja si se ha escrito: vacía no borra la guardada.
      if (d.clave.trim()) cuerpo.geminiApiKey = d.clave.trim();
      await api.put('/ai/gateway/config', cuerpo);
      await queryClient.invalidateQueries({ queryKey: ['ai-gateway-config'] });
    },
    onSuccess: () => {
      set({ clave: '' });
      destello();
      toast('Gateway de IA guardado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <Seccion
      id="gateway"
      titulo="Gateway de IA"
      descripcion={
        <>
          Las peticiones de los clientes pasan por la clave de Gemini de la empresa, que nunca se expone. Cada cuenta usa su propia clave{' '}
          <span className="font-mono">skai_…</span> y su consumo se factura por separado.
        </>
      }
      estado={c ? (c.hasGeminiKey ? { tone: 'ok', label: 'Clave configurada' } : { tone: 'neutral', label: 'Sin clave de Gemini' }) : null}
    >
      <Carga listo={!!c && !!d} consulta={q} alto="h-48">
        {c && d && (
          <>
            <Cuerpo>
              <Field label="Clave de Gemini (API key de Google AI)" hint={c.hasGeminiKey ? 'Ya configurada. Si se deja vacío, no cambia.' : 'Necesaria para que el gateway funcione.'}>
                <input
                  className="input font-mono"
                  type="password"
                  autoComplete="off"
                  value={d.clave}
                  onChange={(e) => set({ clave: e.target.value })}
                  placeholder={c.hasGeminiKey ? '•••••••• configurada' : 'AIza…'}
                />
              </Field>
              <Field label="Modelos permitidos" hint="Separados por comas. Los modelos de imagen quedan excluidos.">
                <textarea
                  className="input min-h-16 font-mono text-xs"
                  value={d.modelos}
                  onChange={(e) => set({ modelos: e.target.value })}
                  placeholder="gemini-2.5-flash, gemini-2.5-pro"
                  spellCheck={false}
                />
              </Field>
              <div className="flex items-start justify-between gap-4 rounded-lg border border-line p-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-txt">Explicar fallos de despliegue con IA</p>
                  <p className="mt-0.5 text-xs leading-5 text-subtle">
                    Muestra «Explicar con IA» en los despliegues fallidos. Envía a Gemini el registro del despliegue con los valores de las variables tachados; el coste va a
                    esta clave.
                  </p>
                </div>
                <Toggle checked={d.explicar} onChange={(v) => set({ explicar: v })} label="Explicar fallos de despliegue con IA" />
              </div>
              {d.explicar && (
                <Field label="Modelo para explicar fallos" hint="Si se deja vacío, se usa el modelo por defecto, gemini-4-hydrogen.">
                  <input
                    className="input font-mono"
                    value={d.modeloExplicar}
                    onChange={(e) => set({ modeloExplicar: e.target.value })}
                    placeholder="gemini-4-hydrogen"
                    spellCheck={false}
                    autoCapitalize="none"
                  />
                </Field>
              )}
            </Cuerpo>
            <PieGuardar
              sucio={sucio}
              guardando={guardar.isPending}
              guardado={guardado}
              onGuardar={() => guardar.mutate()}
              onDescartar={descartar}
              nota={
                <>
                  Los precios de venta se definen como productos de categoría IA en el{' '}
                  <Link to="/catalog" className={ENLACE_TEXTO}>
                    catálogo
                  </Link>
                  .
                </>
              }
            />
          </>
        )}
      </Carga>
    </Seccion>
  );
}
