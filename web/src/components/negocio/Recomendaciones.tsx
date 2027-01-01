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
 * Invitaciones entre clientes: los ajustes del programa (Área de clientes →
 * Presupuestos) y el código de un presupuesto. Está apagado hasta que se activa aquí.
 */

type Estado = 'indicada' | 'concedida' | 'utilizada' | 'descartada' | 'anulada';

interface Recomendacion {
  id: string;
  estado: Estado;
  motivo: string | null;
  recomendador: { id: string; nombre: string };
  presupuesto: { id: string; numero: string; cliente: string } | null;
  descuentoCents: number;
  gastadoCents: number;
  creadaEn: number;
  concedidaEn: number | null;
}

interface Ajustes {
  activo: boolean;
  productosWeb: string[];
  productoRenovacion: string | null;
  descuentoCents: number;
  premios: Record<string, number>;
  invitadoCents: number;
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
  concedida: { label: 'Saldo disponible', tone: 'ok' },
  utilizada: { label: 'Saldo aplicado', tone: 'neutral' },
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
  const importeNoVale = (cents: number) => cents < 100 || cents > 100_000;
  const errInvitado = form && (form.invitadoCents < 0 || form.invitadoCents > 100_000) ? 'Entre 0 y 1000' : null;
  const errCondiciones = form && !/^\d{1,3}\.\d{1,3}$/.test(form.condiciones.trim()) ? 'La versión tiene el formato 1.0' : null;
  const errPremios = !!form && form.productosWeb.some((id) => id in form.premios && importeNoVale(form.premios[id]));
  useGuardarEnBarra({
    pendiente: cambia,
    valido: !errInvitado && !errCondiciones && !errPremios,
    guardando: guardar.isPending,
    // Un importe que no vale en una web sin marcar no se ve: no se envía.
    guardar: () => guardar.mutate({ ...form!, premios: Object.fromEntries(Object.entries(form!.premios).filter(([id, c]) => form!.productosWeb.includes(id) || !importeNoVale(c))) }),
    descartar: () => setForm(guardados!),
  });
  const lista = q.data?.recomendaciones ?? [];
  // Con lo guardado y no con lo marcado: una casilla no cambia de sitio al pulsarla.
  const { webs, extras } = websDelCatalogo(q.data?.productos ?? [], guardados?.productosWeb ?? []);
  // Un importe por servicio: el mismo para todos sus precios.
  const importeDe = (ids: string[]) => (form!.premios[ids.find((id) => id in form!.premios) ?? ''] ?? form!.descuentoCents) / 100;
  const ponerImporte = (ids: string[], euros: string) =>
    setForm({ ...form!, premios: { ...form!.premios, ...Object.fromEntries(ids.map((id) => [id, Math.round(Number(euros) * 100)])) } });
  const casillas = (servicios: ServicioWeb[]) => (
    <ul className="mt-1 divide-y divide-line">
      {servicios.map(({ servicio, ids }) => {
        const demas = form!.productosWeb.filter((id) => !ids.includes(id));
        const marcado = demas.length < form!.productosWeb.length;
        const mal = marcado && importeNoVale(Math.round(importeDe(ids) * 100));
        return (
          <li key={servicio} className="flex min-h-11 flex-wrap items-center justify-between gap-x-3">
            <label className="flex min-w-0 flex-1 items-center gap-2 text-sm text-sub">
              <input type="checkbox" checked={marcado} onChange={(e) => setForm({ ...form!, productosWeb: e.target.checked ? [...demas, ...ids] : demas })} />
              <span className="min-w-0 break-words">{servicio}</span>
            </label>
            {marcado && (
              <span className="flex shrink-0 items-center gap-2">
                <input
                  className="input tnum w-20 text-right"
                  type="number"
                  min={1}
                  max={1000}
                  step="0.01"
                  aria-label={`Importe para quien invita con ${servicio}, en euros sin IVA`}
                  aria-invalid={mal}
                  value={importeDe(ids)}
                  onChange={(e) => ponerImporte(ids, e.target.value)}
                />
                <span className="w-8 text-xs text-subtle">€</span>
              </span>
            )}
            {mal && (
              <p role="alert" className="w-full pb-1 text-right text-xs text-err">
                Entre 1 y 1000
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
  return (
    <section id="recomendaciones" className="card scroll-mt-20">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Invitaciones de clientes</h2>
          <p className="mt-0.5 text-xs text-subtle">
            Quien invita acumula saldo según la web que contrate el invitado. Se descuenta en sus cuotas y presupuestos, nunca en el dominio.
          </p>
        </div>
        {q.data && <StatusBadge tone={q.data.enMarcha ? 'ok' : 'neutral'} label={q.data.enMarcha ? 'Activo' : 'Desactivado'} />}
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar las invitaciones" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !form || !q.data ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-32 w-full" />
        </div>
      ) : (
        <div className="divide-y divide-line">
          <Fila titulo="Programa activo" ayuda="Publica las condiciones en la web y muestra el enlace a los clientes que pueden participar. Al desactivarlo, el saldo concedido se conserva.">
            <Toggle checked={form.activo} onChange={(activo) => setForm({ ...form, activo })} label="Programa de invitaciones activo" />
          </Fila>
          <Fila titulo="Descuento para el invitado" error={errInvitado} ayuda={form.desde ? 'En su primer pago, sin IVA. Cambiarlo exige una versión nueva de las condiciones.' : 'En su primer pago, sin IVA. Con 0 no hay descuento.'}>
            <input
              className="input tnum w-20 text-right"
              type="number"
              min={0}
              max={1000}
              step="0.01"
              aria-label="Descuento del negocio invitado, en euros sin IVA"
              aria-invalid={!!errInvitado}
              value={form.invitadoCents / 100}
              onChange={(e) => setForm({ ...form, invitadoCents: Math.round(Number(e.target.value) * 100) })}
            />
            <span className="w-8 text-xs text-subtle">€</span>
          </Fila>
          <Fila titulo="Versión de las condiciones" error={errCondiciones} ayuda={form.desde ? `Vigentes desde el ${fecha(form.desde)}.` : 'La fecha es la de la primera activación.'}>
            <input className="input w-20 text-right" aria-label="Versión de las condiciones" aria-invalid={!!errCondiciones} value={form.condiciones} onChange={(e) => setForm({ ...form, condiciones: e.target.value })} />
            <span className="w-8" />
          </Fila>
          <fieldset className="px-4 py-3">
            <legend className="float-left w-full text-sm">Webs que cuentan y lo que gana quien invita con cada una</legend>
            <div className="clear-both pt-1">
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
                      invitó a{' '}
                      <Link to={`/quotes/${r.presupuesto.id}`} className="text-acc-soft hover:underline">
                        {r.presupuesto.cliente}
                      </Link>
                    </>
                  )}
                </p>
                <p className="text-xs text-subtle">
                  {fecha(r.creadaEn)} · {r.estado === 'indicada' ? 'hasta ' : ''}{fmtMoney(r.descuentoCents)}
                  {r.gastadoCents > 0 && r.estado === 'concedida' ? `, aplicados ${fmtMoney(r.gastadoCents)}` : ''}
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

/** Código de invitación de un presupuesto. No aparece con el programa apagado y sin código. */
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
        <Gift size={15} className="text-acc-soft" aria-hidden /> Invitación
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
          <Field label="Código de quien le invita" hint="Solo antes de aceptar el presupuesto.">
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
