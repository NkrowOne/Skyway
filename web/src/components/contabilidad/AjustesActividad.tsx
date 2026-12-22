import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { Field, useFlash, useToast } from '../ui';
import { Carga, Cuerpo, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

interface Actividad {
  codigo: string;
  tipo: string;
  epigrafe: string;
}

const CODIGOS = [
  ['', 'Sin indicar'],
  ['A', 'A · Incluida en el IAE'],
  ['B', 'B · No incluida en el IAE'],
  ['C', 'C · No iniciada'],
  ['D', 'D · Arrendamiento no incluido en los anteriores'],
] as const;
/** Tipos de cada código, según el diseño oficial de los libros. C y D no llevan. */
const TIPOS: Record<string, readonly (readonly [string, string])[]> = {
  A: [
    ['03', '03 · Actividad empresarial'],
    ['05', '05 · Actividad profesional'],
    ['04', '04 · Profesional artística o deportiva'],
    ['01', '01 · Arrendamiento de inmuebles'],
    ['02', '02 · Ganadería independiente'],
  ],
  B: [
    ['06', '06 · Otra actividad no sujeta al IAE'],
    ['01', '01 · Agrícola'],
    ['02', '02 · Ganadera dependiente'],
    ['03', '03 · Forestal'],
    ['04', '04 · Producción de mejillón en batea'],
    ['05', '05 · Pesquera'],
  ],
};
const CLAVE = ['accounting-actividad'];

/** La actividad que lleva cada línea de los libros registro de Hacienda. */
export function AjustesActividad() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<{ actividad: Actividad }>('/accounting/actividad') });
  const { d, set, sucio, descartar } = useBorrador(q.data?.actividad);
  const [guardado, destello] = useFlash();
  const guardar = useMutation({
    mutationFn: async (a: Actividad) => {
      await api.put('/accounting/actividad', a);
      await queryClient.invalidateQueries({ queryKey: CLAVE });
    },
    onSuccess: () => {
      toast('Actividad guardada', 'ok');
      destello();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const tipos = TIPOS[d?.codigo ?? ''] ?? [];
  const faltaTipo = tipos.length > 0 && !d?.tipo;

  return (
    <Seccion
      id="actividad"
      titulo="Actividad"
      descripcion="Se anota en cada línea de los libros registro de facturas. El asesor confirma los tres datos."
      estado={q.data ? (q.data.actividad.codigo ? { tone: 'ok', label: 'Completo' } : { tone: 'warn', label: 'Faltan datos' }) : null}
    >
      <Carga listo={!!d} consulta={q} alto="h-40">
        {d && (
          <>
            <Cuerpo>
              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field label="Código">
                  <select className="input" value={d.codigo} onChange={(e) => set({ codigo: e.target.value, tipo: '', ...(e.target.value ? {} : { epigrafe: '' }) })}>
                    {CODIGOS.map(([v, t]) => (
                      <option key={v} value={v}>
                        {t}
                      </option>
                    ))}
                  </select>
                </Field>
                {tipos.length > 0 && (
                  <Field label="Tipo" error={faltaTipo ? 'Elige el tipo de actividad.' : null}>
                    <select className="input" value={d.tipo} onChange={(e) => set({ tipo: e.target.value })} aria-invalid={faltaTipo}>
                      <option value="">Sin indicar</option>
                      {tipos.map(([v, t]) => (
                        <option key={v} value={v}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </Field>
                )}
                {d.codigo && (
                  <Field label="Epígrafe del IAE" hint="Cuatro cifras como mucho, sin puntos.">
                    <input className="input font-mono" maxLength={4} value={d.epigrafe} onChange={(e) => set({ epigrafe: e.target.value.toUpperCase() })} spellCheck={false} />
                  </Field>
                )}
              </div>
            </Cuerpo>
            <PieGuardar sucio={sucio} guardando={guardar.isPending} guardado={guardado} invalido={faltaTipo} onGuardar={() => guardar.mutate(d)} onDescartar={descartar} />
          </>
        )}
      </Carga>
    </Seccion>
  );
}
