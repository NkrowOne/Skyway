import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { Button, Field, Modal, useToast } from '../ui';
import { Carga, Cuerpo, Seccion } from './Seccion';

interface Plazo {
  id: string;
  modelo: string;
  periodo: string;
  concepto: string;
  desde: string;
  hasta: string;
  domiciliarHasta: string | null;
  estadoFecha: 'oficial' | 'provisional';
  presentadoAt: number | null;
  nota: string;
}
interface Calendario {
  year: number;
  regimenIva: 'trimestral' | 'anual';
  plazos: Plazo[];
}

const CLAVE = 'accounting-plazos';
const FECHA = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const fecha = (dia: string) => FECHA.format(new Date(`${dia}T00:00:00Z`));

/**
 * Régimen de IVA y fechas del calendario fiscal. Los avisos salen en
 * «Pendiente» y en el resumen diario; aquí se corrige una fecha o se marca un
 * plazo como presentado.
 */
export function AjustesCalendario() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const hoy = new Date();
  // En diciembre lo que interesa ya es el año que viene.
  const [anio, setAnio] = useState(hoy.getFullYear() + (hoy.getMonth() === 11 ? 1 : 0));
  const [editando, setEditando] = useState<Plazo | null>(null);
  const q = useQuery({ queryKey: [CLAVE, anio], queryFn: () => api.get<Calendario>(`/accounting/plazos?year=${anio}`) });

  const cambiar = useMutation({
    mutationFn: async (c: { ruta: string; cuerpo: Record<string, unknown>; post?: boolean }) => {
      await (c.post ? api.post(c.ruta, c.cuerpo) : api.put(c.ruta, c.cuerpo));
      await Promise.all([[CLAVE], ['pendientes']].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    },
    onSuccess: () => {
      setEditando(null);
      toast('Calendario fiscal guardado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <Seccion
      id="calendario"
      titulo="Calendario fiscal"
      descripcion="Avisa 15, 7 y 2 días antes de cada plazo en «Pendiente» y en el resumen diario. Skyway no presenta ni paga ningún impuesto. Solo figuran los modelos que corresponden según las facturas y los gastos."
    >
      <Carga listo={!!q.data} consulta={q} alto="h-56">
        {q.data && (
          <Cuerpo>
            <div className="grid gap-3.5 sm:grid-cols-2">
              <Field label="Régimen de IVA" hint="Lo confirma el asesor.">
                <select
                  className="input"
                  value={q.data.regimenIva}
                  disabled={cambiar.isPending}
                  onChange={(e) => cambiar.mutate({ ruta: '/accounting/regimen-iva', cuerpo: { regimen: e.target.value } })}
                >
                  <option value="trimestral">Declaración trimestral</option>
                  <option value="anual">Declaración anual</option>
                </select>
              </Field>
              <Field label="Año">
                <select className="input" value={anio} onChange={(e) => setAnio(Number(e.target.value))}>
                  {[hoy.getFullYear(), hoy.getFullYear() + 1].map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            {q.data.plazos.length === 0 ? (
              <p className="text-sm text-sub">No hay plazos fiscales en {anio}.</p>
            ) : (
              <ul className="divide-y divide-line rounded-lg border border-line">
                {q.data.plazos.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5">
                    <div className="min-w-0 flex-1 basis-56">
                      <p className="text-sm text-txt">
                        {p.modelo} · {p.concepto}
                      </p>
                      <p className="text-xs leading-5 text-subtle">
                        {p.periodo}. Hasta el {fecha(p.hasta)}
                        {p.domiciliarHasta && `; con domiciliación, hasta el ${fecha(p.domiciliarHasta)}`}
                        {p.estadoFecha === 'provisional' && '. Fecha provisional'}
                        {p.nota && `. ${p.nota}`}
                      </p>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <Button size="sm" variant="ghost" aria-label={`Cambiar el plazo de ${p.modelo}, ${p.periodo}`} onClick={() => setEditando(p)}>
                        Cambiar
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={cambiar.isPending}
                        onClick={() => cambiar.mutate({ ruta: `/accounting/plazos/${p.id}/presentado`, cuerpo: { presentado: !p.presentadoAt }, post: true })}
                      >
                        {p.presentadoAt ? 'Deshacer la presentación' : 'Marcar como presentado'}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Cuerpo>
        )}
      </Carga>
      {editando && (
        <EditarPlazo plazo={editando} guardando={cambiar.isPending} onClose={() => setEditando(null)} onGuardar={(cuerpo) => cambiar.mutate({ ruta: `/accounting/plazos/${editando.id}`, cuerpo })} />
      )}
    </Seccion>
  );
}

function EditarPlazo({ plazo, guardando, onClose, onGuardar }: { plazo: Plazo; guardando: boolean; onClose: () => void; onGuardar: (cuerpo: Record<string, unknown>) => void }) {
  const [d, setD] = useState({ desde: plazo.desde, hasta: plazo.hasta, domiciliarHasta: plazo.domiciliarHasta ?? '', estadoFecha: plazo.estadoFecha, nota: plazo.nota });
  const set = (patch: Partial<typeof d>) => setD((x) => ({ ...x, ...patch }));
  return (
    <Modal open onClose={onClose} title={`${plazo.modelo}, ${plazo.periodo}`}>
      <div className="flex flex-col gap-3.5">
        <div className="grid gap-3.5 sm:grid-cols-2">
          <Field label="Primer día">
            <input className="input" type="date" value={d.desde} onChange={(e) => set({ desde: e.target.value })} />
          </Field>
          <Field label="Último día">
            <input className="input" type="date" value={d.hasta} onChange={(e) => set({ hasta: e.target.value })} />
          </Field>
          <Field label="Último día para domiciliar" hint="Vacío si no se puede domiciliar.">
            <input className="input" type="date" value={d.domiciliarHasta} onChange={(e) => set({ domiciliarHasta: e.target.value })} />
          </Field>
          <Field label="Fecha">
            <select className="input" value={d.estadoFecha} onChange={(e) => set({ estadoFecha: e.target.value as Plazo['estadoFecha'] })}>
              <option value="oficial">Oficial</option>
              <option value="provisional">Provisional</option>
            </select>
          </Field>
        </div>
        <Field label="Nota">
          <input className="input" maxLength={500} value={d.nota} onChange={(e) => set({ nota: e.target.value })} />
        </Field>
        <div className="mt-1 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button loading={guardando} disabled={!d.desde || !d.hasta} onClick={() => onGuardar({ ...d, domiciliarHasta: d.domiciliarHasta || null })}>
            Guardar
          </Button>
        </div>
      </div>
    </Modal>
  );
}
