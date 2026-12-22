import { Link } from 'react-router-dom';
import { useMutation, useQueryClient, UseQueryResult } from '@tanstack/react-query';
import { api } from '../../api';
import { AiProvider } from '../../aitypes';
import { AiGatewayConfig } from '../../types';
import { Field, Toggle, useFlash, useToast } from '../ui';
import { Carga, Cuerpo, ENLACE_TEXTO, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

interface Borrador {
  /** Clave nueva de cada proveedor; vacía significa «no cambiar la guardada». */
  claves: Record<AiProvider, string>;
  modelos: string;
  explicar: boolean;
  modeloExplicar: string;
}

const SIN_CLAVES: Record<AiProvider, string> = { gemini: '', anthropic: '', openai: '' };

/** Lo propio de la clave de cada proveedor: cómo se llama, a qué se parece y el campo con el que se guarda. */
const CLAVES: Record<AiProvider, { etiqueta: string; ejemplo: string; campo: string }> = {
  gemini: { etiqueta: 'Clave de Gemini (API key de Google AI)', ejemplo: 'AIza…', campo: 'geminiApiKey' },
  anthropic: { etiqueta: 'Clave de Anthropic (API key)', ejemplo: 'sk-ant-…', campo: 'anthropicApiKey' },
  openai: { etiqueta: 'Clave de OpenAI (API key)', ejemplo: 'sk-…', campo: 'openaiApiKey' },
};

/** La IA que se vende: las claves de la empresa en cada proveedor, los modelos que se ofrecen y la explicación de fallos. */
export function GatewayIa({ q }: { q: UseQueryResult<AiGatewayConfig> }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [guardado, destello] = useFlash();
  const c = q.data;
  const { d, set, sucio, descartar } = useBorrador<Borrador>(
    c ? { claves: SIN_CLAVES, modelos: c.allowedModels.join(', '), explicar: c.explainEnabled, modeloExplicar: c.explainModel } : undefined,
  );

  const guardar = useMutation({
    mutationFn: async () => {
      if (!d) return;
      const cuerpo: Record<string, unknown> = {
        allowedModels: d.modelos.split(',').map((m) => m.trim()).filter(Boolean),
        explainEnabled: d.explicar,
        explainModel: d.modeloExplicar.trim(),
      };
      // Una clave solo viaja si se ha escrito: vacía no borra la guardada.
      for (const p of Object.keys(CLAVES) as AiProvider[]) {
        if (d.claves[p].trim()) cuerpo[CLAVES[p].campo] = d.claves[p].trim();
      }
      await api.put('/ai/gateway/config', cuerpo);
      // Con una clave nueva cambian también los modelos que se ofrecen y sus precios.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['ai-gateway-config'] }),
        queryClient.invalidateQueries({ queryKey: ['ai-model-prices'] }),
        queryClient.invalidateQueries({ queryKey: ['ai-interna'] }),
        queryClient.invalidateQueries({ queryKey: ['conexiones'] }),
      ]);
    },
    onSuccess: () => {
      set({ claves: SIN_CLAVES });
      destello();
      toast('IA de los clientes guardada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const conClave = c ? c.providers.filter((p) => p.hasKey) : [];
  return (
    <Seccion
      id="gateway"
      titulo="IA de los clientes"
      descripcion={
        <>
          Las claves de la empresa en cada proveedor. Cada cliente usa la suya, <span className="font-mono">skai_…</span>, y paga su consumo.
        </>
      }
      estado={
        c
          ? conClave.length
            ? { tone: 'ok', label: conClave.length === c.providers.length ? 'Todos los proveedores con clave' : `Con clave: ${conClave.map((p) => p.label).join(', ')}` }
            : { tone: 'neutral', label: 'Sin clave de ningún proveedor' }
          : null
      }
    >
      <Carga listo={!!c && !!d} consulta={q} alto="h-48">
        {c && d && (
          <>
            <Cuerpo>
              {c.providers.map((p) => (
                <Field
                  key={p.id}
                  label={CLAVES[p.id].etiqueta}
                  hint={p.hasKey ? 'Ya configurada. Si se deja vacío, no cambia.' : `Necesaria para servir los modelos de ${p.label}.`}
                >
                  <input
                    className="input font-mono"
                    type="password"
                    autoComplete="off"
                    value={d.claves[p.id]}
                    onChange={(e) => set({ claves: { ...d.claves, [p.id]: e.target.value } })}
                    placeholder={p.hasKey ? '•••••••• configurada' : CLAVES[p.id].ejemplo}
                  />
                </Field>
              ))}
              <Field label="Modelos permitidos" hint="Separados por comas, de cualquier proveedor. Los modelos de imagen quedan excluidos. Los modelos nuevos con tarifa conocida se ofrecen en «Modelos disponibles».">
                <textarea
                  className="input min-h-16 font-mono text-xs"
                  value={d.modelos}
                  onChange={(e) => set({ modelos: e.target.value })}
                  placeholder="gemini-2.5-flash, claude-sonnet-5-5, gpt-5.4-mini"
                  spellCheck={false}
                />
              </Field>
              <div className="flex items-start justify-between gap-4 rounded-lg border border-line p-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-txt">Explicar fallos de despliegue con IA</p>
                  <p className="mt-0.5 text-xs leading-5 text-subtle">
                    Muestra «Explicar con IA» en los despliegues fallidos. Envía a Gemini el registro del despliegue con los valores de las variables tachados; el coste va a
                    la clave de Gemini.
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
                  Con el cobro por catálogo, los precios de venta se definen como productos de categoría IA en el{' '}
                  <Link to="/catalog" className={ENLACE_TEXTO}>
                    catálogo
                  </Link>
                  ; con coste + margen, en «Beneficio por modelo».
                </>
              }
            />
          </>
        )}
      </Carga>
    </Seccion>
  );
}
