import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { Button, EditorBar, ErrorState, Field, NumberInput, Skeleton, Toggle, useToast } from '../ui';
import type { AjustesBandeja, RespuestaRapida } from './datos';

interface Datos {
  ajustes: AjustesBandeja;
  respuestasRapidas: RespuestaRapida[];
}

const MAX_RAPIDAS = 50;

export function AjustesDeLaBandeja() {
  const datos = useQuery({ queryKey: ['whatsapp', 'bandeja-ajustes'], queryFn: () => api.get<Datos>('/whatsapp/bandeja-ajustes') });
  if (datos.isLoading)
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-40" />
        <Skeleton className="h-40" />
      </div>
    );
  if (!datos.data) return <ErrorState error={datos.error} onRetry={() => datos.refetch()} retrying={datos.isFetching} />;
  return <Formulario key={JSON.stringify(datos.data)} datos={datos.data} />;
}

function Formulario({ datos }: { datos: Datos }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [a, setA] = useState(datos.ajustes);
  const [rapidas, setRapidas] = useState(datos.respuestasRapidas);
  const set = <K extends keyof AjustesBandeja>(k: K, v: AjustesBandeja[K]) => setA((antes) => ({ ...antes, [k]: v }));
  const cambiaA = JSON.stringify(a) !== JSON.stringify(datos.ajustes);
  const cambianRapidas = JSON.stringify(rapidas) !== JSON.stringify(datos.respuestasRapidas);

  const guardar = useMutation({
    mutationFn: async () => {
      if (cambiaA) await api.put('/whatsapp/bandeja-ajustes', a);
      if (cambianRapidas) await api.put('/whatsapp/respuestas-rapidas', { respuestas: rapidas });
    },
    onSuccess: () => {
      toast('Ajustes guardados', 'ok');
      void qc.invalidateQueries({ queryKey: ['whatsapp'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const cambiarRapida = (i: number, cambio: Partial<RespuestaRapida>) => setRapidas((antes) => antes.map((r, n) => (n === i ? { ...r, ...cambio } : r)));

  return (
    <div className="flex flex-col gap-5">
      <section className="card divide-y divide-line">
        <Interruptor titulo="Cierre automático" detalle="Resuelve las conversaciones en las que el cliente no contesta. Nunca las reclamaciones, las peticiones sobre datos ni los negocios con propuesta." valor={a.cierreAutomatico} onChange={(v) => set('cierreAutomatico', v)} />
        {a.cierreAutomatico && (
          <>
            <div className="p-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Cierre tras la última respuesta (horas)" hint="Entre 24 y 168.">
                  <NumberInput className="input" inputMode="numeric" min={24} max={168} value={a.cierreHoras} onChange={(v) => set('cierreHoras', v)} />
                </Field>
                {a.recordatorio && (
                  <Field label="Recordatorio tras el último mensaje del cliente (horas)" hint="Entre 4 y 23, para que no tenga coste.">
                    <NumberInput className="input" inputMode="numeric" min={4} max={23} value={a.recordatorioHoras} onChange={(v) => set('recordatorioHoras', v)} />
                  </Field>
                )}
              </div>
            </div>
            <Interruptor titulo="Recordatorio antes del cierre" detalle="Un solo mensaje, fuera del horario de silencio." valor={a.recordatorio} onChange={(v) => set('recordatorio', v)} />
            {a.recordatorio && (
              <div className="p-5">
                <Field label="Texto del recordatorio" hint="{nombre} es el nombre del contacto. Legal ha revisado este texto: consulta cualquier cambio.">
                  <textarea className="input min-h-24" maxLength={600} value={a.textoRecordatorio} onChange={(e) => set('textoRecordatorio', e.target.value)} />
                </Field>
              </div>
            )}
          </>
        )}
        <Interruptor titulo="Resumen y tema automáticos" detalle="La IA resume las conversaciones por responder. Nunca las reservadas." valor={a.resumenAutomatico} onChange={(v) => set('resumenAutomatico', v)} />
      </section>

      <section className="card">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <h2 className="text-base font-semibold">Respuestas rápidas</h2>
          <Button size="sm" variant="secondary" disabled={rapidas.length >= MAX_RAPIDAS} onClick={() => setRapidas([...rapidas, { atajo: '', titulo: '', texto: '' }])}>
            <Plus size={13} /> Añadir
          </Button>
        </div>
        {rapidas.length === 0 && <p className="border-t border-line px-5 py-4 text-sm text-sub">Sin respuestas rápidas.</p>}
        {rapidas.map((r, i) => (
          <fieldset key={i} className="grid min-w-0 gap-3 border-t border-line p-5 sm:grid-cols-[12rem_minmax(0,1fr)_auto]">
            <legend className="sr-only">Respuesta {i + 1}</legend>
            <Field label="Atajo">
              <input className="input" maxLength={20} autoCapitalize="none" spellCheck={false} placeholder="pago" value={r.atajo} onChange={(e) => cambiarRapida(i, { atajo: e.target.value.replace(/^\//, '').toLowerCase() })} />
            </Field>
            <Field label="Título">
              <input className="input" maxLength={60} value={r.titulo} onChange={(e) => cambiarRapida(i, { titulo: e.target.value })} />
            </Field>
            <Button variant="ghost" className="self-center max-sm:order-last max-sm:justify-self-start" onClick={() => setRapidas(rapidas.filter((_, n) => n !== i))} aria-label={`Eliminar la respuesta ${r.titulo || i + 1}`}>
              <Trash2 size={15} /> <span className="sm:hidden">Eliminar</span>
            </Button>
            <div className="min-w-0 sm:col-span-3">
              <Field label="Texto">
                <textarea className="input min-h-20" maxLength={1500} value={r.texto} onChange={(e) => cambiarRapida(i, { texto: e.target.value })} />
              </Field>
            </div>
          </fieldset>
        ))}
      </section>

      <EditorBar
        dirty={cambiaA || cambianRapidas}
        saving={guardar.isPending}
        onSave={() => guardar.mutate()}
        onDiscard={() => {
          setA(datos.ajustes);
          setRapidas(datos.respuestasRapidas);
        }}
        saveLabel="Guardar ajustes"
      />
    </div>
  );
}

function Interruptor({ titulo, detalle, valor, onChange }: { titulo: string; detalle: string; valor: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-4 p-5">
      <div className="min-w-0">
        <h2 className="text-base font-semibold">{titulo}</h2>
        <p className="mt-0.5 text-sm text-sub">{detalle}</p>
      </div>
      <Toggle checked={valor} onChange={onChange} label={titulo} />
    </div>
  );
}
