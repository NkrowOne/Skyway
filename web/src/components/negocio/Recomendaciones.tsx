import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Gift } from 'lucide-react';
import { api } from '../../api';
import { fecha } from '../../negocio';
import { fmtMoney } from '../../utils';
import { useGuardarEnBarra } from '../ajustes/PaginaPestanas';
import { Dias, Fila } from '../ajustes/Filas';
import { Plegado } from '../ajustes/Seccion';
import { Button, ErrorState, Field, Skeleton, StatusBadge, Toggle, useToast } from '../ui';

/*
 * Recomendaciones entre clientes: los ajustes del programa (Área de clientes →
 * Presupuestos) y el código de un presupuesto. Está apagado hasta que se activa aquí.
 */

type Estado = 'indicada' | 'concedida' | 'utilizada' | 'descartada' | 'anulada';

interface Recomendacion {
  id: string;
  estado: Estado;
  motivo: string | null;
  recomendador: { id: string; nombre: string };
  presupuesto: { id: string; numero: string; cliente: string } | null;
  creadaEn: number;
  concedidaEn: number | null;
}

interface Ajustes {
  activo: boolean;
  productosWeb: string[];
  productoRenovacion: string | null;
  descuentoCents: number;
  condiciones: string;
  desde: number | null;
}

interface Respuesta {
  ajustes: Ajustes;
  enMarcha: boolean;
  productos: { id: string; nombre: string; centimos: number; anual: boolean; web: boolean; servicio: string }[];
}

const ESTADO: Record<Estado, { label: string; tone: 'ok' | 'info' | 'warn' | 'neutral' }> = {
  indicada: { label: 'Pendiente del pago', tone: 'info' },
  concedida: { label: 'Descuento sin utilizar', tone: 'ok' },
  utilizada: { label: 'Descuento utilizado', tone: 'neutral' },
  descartada: { label: 'Sin descuento', tone: 'neutral' },
  anulada: { label: 'Anulada', tone: 'neutral' },
};

interface ServicioWeb {
  servicio: string;
  /** Sus precios: el alta y las cuotas. */
  ids: string[];
}

/**
 * Una casilla por servicio, no por precio. Una web tiene un precio anual (su cuota o su
 * renovación); un blog o un idioma, no: son extras y van aparte. Lo que ya esté elegido se ve siempre.
 */
export function websDelCatalogo(productos: Respuesta['productos'], elegidos: string[]): { webs: ServicioWeb[]; extras: ServicioWeb[] } {
  const grupos = new Map<string, Respuesta['productos']>();
  for (const p of productos) if (p.web || elegidos.includes(p.id)) grupos.set(p.servicio, [...(grupos.get(p.servicio) ?? []), p]);
  const lista = [...grupos].map(([servicio, precios]) => ({ servicio, ids: precios.map((p) => p.id), aLaVista: precios.some((p) => p.anual || elegidos.includes(p.id)) }));
  const de = (aLaVista: boolean) => lista.filter((s) => s.aLaVista === aLaVista).map(({ servicio, ids }) => ({ servicio, ids }));
  return { webs: de(true), extras: de(false) };
}

export function AjustesRecomendaciones() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['recomendaciones'], queryFn: () => api.get<Respuesta & { recomendaciones: Recomendacion[] }>('/recomendaciones') });
  // Solo los ajustes: una recomendación nueva en la lista no deshace lo que se está cambiando.
  const guardados = q.data?.ajustes;
  const [form, setForm] = useState<Ajustes | null>(null);
  useEffect(() => {
    if (guardados) setForm(guardados);
  }, [guardados]);
  const guardar = useMutation({
    mutationFn: ({ desde: _desde, ...a }: Ajustes) => api.put<Respuesta>('/recomendaciones/ajustes', a),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recomendaciones'] });
      toast('Ajustes guardados', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Sin el orden de las webs: quitar una y volver a marcarla no es un cambio.
  const comparable = (a: Ajustes) => JSON.stringify({ ...a, productosWeb: [...a.productosWeb].sort() });
  const cambia = !!form && !!guardados && comparable(form) !== comparable(guardados);
  // Lo mismo que admite el servidor: sin esto solo dice «Revisa los datos enviados.» y no marca el campo.
  const errDescuento = form && (form.descuentoCents < 100 || form.descuentoCents > 100_000) ? 'Entre 1 y 1000' : null;
  const errCondiciones = form && !/^\d{1,3}\.\d{1,3}$/.test(form.condiciones.trim()) ? 'La versión tiene el formato 1.0' : null;
  useGuardarEnBarra({ pendiente: cambia, valido: !errDescuento && !errCondiciones, guardando: guardar.isPending, guardar: () => guardar.mutate(form!), descartar: () => setForm(guardados!) });
  const lista = q.data?.recomendaciones ?? [];
  // Con lo guardado y no con lo marcado: una casilla no cambia de sitio al pulsarla.
  const { webs, extras } = websDelCatalogo(q.data?.productos ?? [], guardados?.productosWeb ?? []);
  const casillas = (servicios: ServicioWeb[]) => (
    <div className="mt-2 grid gap-2 sm:grid-cols-2">
      {servicios.map(({ servicio, ids }) => {
        const demas = form!.productosWeb.filter((id) => !ids.includes(id));
        return (
          <label key={servicio} className="flex min-w-0 items-center gap-2 text-sm text-sub">
            <input
              type="checkbox"
              checked={demas.length < form!.productosWeb.length}
              onChange={(e) => setForm({ ...form!, productosWeb: e.target.checked ? [...demas, ...ids] : demas })}
            />
            <span className="min-w-0 break-words">{servicio}</span>
          </label>
        );
      })}
    </div>
  );
  return (
    <section id="recomendaciones" className="card scroll-mt-20">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Recomendaciones de clientes</h2>
          <p className="mt-0.5 text-xs text-subtle">
            Quien recomienda obtiene un descuento en su próxima renovación anual o contratación, sin el dominio. Uno por año.
          </p>
        </div>
        {q.data && <StatusBadge tone={q.data.enMarcha ? 'ok' : 'neutral'} label={q.data.enMarcha ? 'Activo' : 'Desactivado'} />}
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar las recomendaciones" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !form || !q.data ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-32 w-full" />
        </div>
      ) : (
        <div className="divide-y divide-line">
          <Fila titulo="Programa activo" ayuda="Publica las condiciones en la web y muestra el enlace a los clientes que pueden participar. Al desactivarlo, los descuentos concedidos se conservan.">
            <Toggle checked={form.activo} onChange={(activo) => setForm({ ...form, activo })} label="Programa activo de recomendaciones" />
          </Fila>
          <Fila titulo="Descuento" error={errDescuento} ayuda={form.desde ? 'En euros, sin IVA. Cambiarlo exige una versión nueva de las condiciones.' : 'En euros, sin IVA.'}>
            <input
              className="input tnum w-20 text-right"
              type="number"
              min={1}
              max={1000}
              step="0.01"
              aria-label="Descuento en euros, sin IVA"
              aria-invalid={!!errDescuento}
              value={form.descuentoCents / 100}
              onChange={(e) => setForm({ ...form, descuentoCents: Math.round(Number(e.target.value) * 100) })}
            />
            <span className="w-8 text-xs text-subtle">€</span>
          </Fila>
          <Fila apilada titulo="Renovación de los clientes que participan">
            <select
              className="input w-full min-w-0 sm:w-[26rem]"
              aria-label="Renovación de los clientes que participan"
              value={form.productoRenovacion ?? ''}
              onChange={(e) => setForm({ ...form, productoRenovacion: e.target.value || null })}
            >
              <option value="">Sin elegir</option>
              {q.data.productos
                .filter((p) => p.anual)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.nombre} · {fmtMoney(p.centimos)}
                  </option>
                ))}
            </select>
          </Fila>
          <Fila titulo="Versión de las condiciones" error={errCondiciones} ayuda={form.desde ? `Vigentes desde el ${fecha(form.desde)}.` : 'La fecha es la de la primera activación.'}>
            <input className="input w-20 text-right" aria-label="Versión de las condiciones" aria-invalid={!!errCondiciones} value={form.condiciones} onChange={(e) => setForm({ ...form, condiciones: e.target.value })} />
            <span className="w-8" />
          </Fila>
          <fieldset className="px-4 py-3">
            <legend className="float-left w-full text-sm">Webs que cuentan al contratarlas</legend>
            <div className="clear-both pt-3">
              {webs.length > 0 ? casillas(webs) : <p className="mt-2 text-xs text-subtle">No hay ninguna web en el catálogo.</p>}
              {extras.length > 0 && (
                <Plegado titulo="Otros servicios de web" className="mt-3">
                  {casillas(extras)}
                </Plegado>
              )}
            </div>
          </fieldset>
        </div>
      )}
      {lista.length > 0 && (
        <ul className="divide-y divide-line border-t border-line">
          {lista.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <div className="min-w-0">
                <p className="break-words text-sm">
                  <Link to={`/workspaces/${r.recomendador.id}`} className="text-acc-soft hover:underline">
                    {r.recomendador.nombre}
                  </Link>
                  {r.presupuesto && (
                    <>
                      {' '}
                      recomendó a{' '}
                      <Link to={`/quotes/${r.presupuesto.id}`} className="text-acc-soft hover:underline">
                        {r.presupuesto.cliente}
                      </Link>
                    </>
                  )}
                </p>
                <p className="text-xs text-subtle">
                  {fecha(r.creadaEn)}
                  {r.motivo ? ` · ${r.motivo}` : ''}
                </p>
              </div>
              <StatusBadge tone={ESTADO[r.estado].tone} label={ESTADO[r.estado].label} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Código de recomendación de un presupuesto. No aparece con el programa apagado y sin código. */
export function RecomendacionPresupuesto({ quoteId, aceptado }: { quoteId: string; aceptado: boolean }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const clave = ['recomendacion', quoteId];
  const q = useQuery({ queryKey: clave, queryFn: () => api.get<{ enMarcha: boolean; recomendacion: Recomendacion | null }>(`/quotes/${quoteId}/recomendacion`) });
  const [codigo, setCodigo] = useState('');
  const guardar = useMutation({
    mutationFn: (c: string | null) => api.put<{ enMarcha: boolean; recomendacion: Recomendacion | null }>(`/quotes/${quoteId}/recomendacion`, { codigo: c }),
    onSuccess: (r) => {
      queryClient.setQueryData(clave, r);
      setCodigo('');
      toast(r.recomendacion ? 'Código guardado' : 'Código retirado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const r = q.data?.recomendacion ?? null;
  if (!q.data || (!r && (!q.data.enMarcha || aceptado))) return null;
  return (
    <section className="card p-4">
      <h2 className="flex items-center gap-2 text-base font-semibold">
        <Gift size={15} className="text-acc-soft" aria-hidden /> Recomendación
      </h2>
      {r ? (
        <div className="mt-3 flex flex-col gap-2 text-sm">
          <p className="break-words">
            De{' '}
            <Link to={`/workspaces/${r.recomendador.id}`} className="text-acc-soft hover:underline">
              {r.recomendador.nombre}
            </Link>
          </p>
          <div>
            <StatusBadge tone={ESTADO[r.estado].tone} label={ESTADO[r.estado].label} />
          </div>
          {r.motivo && <p className="text-xs text-subtle">{r.motivo}</p>}
          {!aceptado && r.estado === 'indicada' && (
            <Button size="sm" variant="secondary" className="self-start" onClick={() => guardar.mutate(null)} loading={guardar.isPending}>
              Retirar código
            </Button>
          )}
        </div>
      ) : (
        <form
          className="mt-3 flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            guardar.mutate(codigo);
          }}
        >
          <Field label="Código de quien lo recomienda" hint="Solo antes de aceptar el presupuesto.">
            <input className="input font-mono" value={codigo} maxLength={12} autoComplete="off" onChange={(e) => setCodigo(e.target.value)} />
          </Field>
          <Button size="sm" type="submit" className="self-start" disabled={!codigo.trim()} loading={guardar.isPending}>
            Guardar código
          </Button>
        </form>
      )}
    </section>
  );
}
