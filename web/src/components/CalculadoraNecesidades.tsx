import { useId, useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Info, Loader2, Minus, Plus } from 'lucide-react';
import { api } from '../api';
import { useDebounced } from '../hooks';
import { Button, Chip, EmptyState, ErrorState, Field, NumberInput, Segmented, Skeleton, StatusBadge, Toggle } from './ui';
import {
  ModuleDef,
  NecesidadesCampo,
  NecesidadesEntrada,
  NecesidadesPrecio,
  NecesidadesResultado,
  Plan,
  PropuestaCuenta,
  TraficoNivel,
} from '../types';
import { cx, fmtMoney } from '../utils';
import { fmtCapacidad, fmtNucleos, fmtNum } from './formatoCuota';

/**
 * Calculadora de necesidades de un cliente.
 *
 * El administrador describe lo que va a ejecutar el cliente (webs, aplicaciones,
 * bases de datos…) y el servidor devuelve la cuota, el plan que la cubre y su
 * precio, con el cálculo a la vista. El cálculo vive en el servidor a propósito:
 * es el mismo que usan la API y los agentes, y así la cifra que se enseña aquí
 * no puede divergir de la que se aplica.
 */

/** Valores de partida: el caso más común es una aplicación con poco tráfico y una persona. */
export const ENTRADA_INICIAL: NecesidadesEntrada = {
  webs: 0,
  apps: 1,
  workers: 0,
  wordpress: 0,
  basesDatos: 0,
  caches: 0,
  almacenamientoGb: 0,
  trafico: 'bajo',
  usuarios: 1,
  proyectos: null,
  dominiosPropios: false,
  correo: false,
  copias: false,
  ia: null,
};

const TRAFICO: { key: TraficoNivel; label: string }[] = [
  { key: 'bajo', label: 'Bajo' },
  { key: 'medio', label: 'Medio' },
  { key: 'alto', label: 'Alto' },
];

const TRAFICO_AYUDA: Record<TraficoNivel, string> = {
  bajo: 'Webs corporativas, herramientas internas o proyectos en pruebas.',
  medio: 'Tiendas y aplicaciones con uso diario constante.',
  alto: 'Muchas visitas simultáneas o picos frecuentes.',
};

const TRAFICO_NOMBRE: Record<TraficoNivel, string> = { bajo: 'bajo', medio: 'medio', alto: 'alto' };

const CAMPO_LABEL: Record<NecesidadesCampo, string> = {
  cpu: 'CPU',
  memory: 'Memoria',
  disk: 'Disco',
  projects: 'Proyectos',
  services: 'Servicios',
  members: 'Personas',
  modules: 'Módulos',
};

/** Proyectos que calcula el servidor cuando no se fijan a mano: uno por web o aplicación. */
function proyectosAutomaticos(e: NecesidadesEntrada): number {
  return Math.max(1, e.webs + e.apps + e.wordpress);
}

/** Sin nada que ejecutar no hay cuota que calcular: se pide antes de consultar. */
function sinPiezas(e: NecesidadesEntrada): boolean {
  return e.webs + e.apps + e.workers + e.wordpress + e.basesDatos + e.caches === 0 && e.almacenamientoGb === 0;
}

/**
 * El plan que se aplicaría. Con «a medida» no hay elección: ningún plan cubre y
 * se parte del más cercano. Si no, la elección del usuario solo vale mientras
 * siga cubriendo; al cambiar las necesidades vuelve a mandar la recomendación.
 */
function planElegido(r: NecesidadesResultado, elegido: string | null): string | null {
  if (r.recomendado.aMedida) return r.recomendado.planId;
  if (elegido && r.planes.some((p) => p.id === elegido && p.cubre)) return elegido;
  return r.recomendado.planId;
}

/** Precio del plan elegido: el del recomendado o el que trae cada plan del servidor. */
function precioDe(r: NecesidadesResultado, planId: string | null): NecesidadesPrecio | null {
  if (planId === r.recomendado.planId) return r.precio;
  // Cada plan trae su precio calculado en el servidor, con la misma cuenta que
  // el recomendado: aquí no se repite la fórmula (ni su redondeo).
  return r.planes.find((p) => p.id === planId)?.precio ?? null;
}

/**
 * Lo que se entrega al aplicar. A medida, la cuota entera va como override y
 * los módulos son los del plan de partida más los imprescindibles: si solo se
 * mandaran los imprescindibles, la cuenta perdería los que el plan ya daba.
 * Devuelve null mientras no se conozcan los módulos de ese plan.
 */
function construirPropuesta(r: NecesidadesResultado, planId: string | null, planes: Plan[] | undefined): PropuestaCuenta | null {
  if (!r.recomendado.aMedida) return { planId, overrides: null, modules: null };
  let delPlan: string[] = [];
  if (planId) {
    const plan = planes?.find((p) => p.id === planId);
    if (!plan) return null;
    delPlan = plan.modules;
  }
  return { planId, overrides: { ...r.cuota }, modules: [...new Set([...delPlan, ...r.modulos])] };
}

// ---------------- Controles ----------------

const PASO_BTN =
  'press flex h-8 w-8 items-center justify-center text-sub hover:bg-surface2 hover:text-txt focus-visible:outline-offset-[-2px] disabled:opacity-40 max-sm:h-10 max-sm:w-10';

function Contador({
  label,
  hint,
  nombre,
  value,
  onChange,
  min = 0,
  max = 999,
  step = 1,
}: {
  label: string;
  hint?: React.ReactNode;
  /** Nombre en minúsculas para los botones de lector de pantalla («Reducir bases de datos»). */
  nombre: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  const id = useId();
  const fijar = (v: number) => onChange(Math.min(max, Math.max(min, Math.round(v))));
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <div className="min-w-0">
        <p id={id} className="text-sm text-txt">{label}</p>
        {hint && <div className="mt-0.5 text-xs leading-4 text-subtle">{hint}</div>}
      </div>
      <div className="flex shrink-0 items-center overflow-hidden rounded-lg border border-line">
        <button type="button" onClick={() => fijar(value - step)} disabled={value <= min} aria-label={`Reducir ${nombre}`} className={PASO_BTN}>
          <Minus size={14} aria-hidden />
        </button>
        <NumberInput
          value={value}
          min={min}
          max={max}
          emptyValue={min}
          inputMode="numeric"
          aria-labelledby={id}
          onChange={fijar}
          className="tnum h-8 w-12 border-x border-line bg-bg px-1 text-center text-sm text-txt focus-visible:outline-offset-[-2px] max-sm:h-10"
        />
        <button type="button" onClick={() => fijar(value + step)} disabled={value >= max} aria-label={`Aumentar ${nombre}`} className={PASO_BTN}>
          <Plus size={14} aria-hidden />
        </button>
      </div>
    </div>
  );
}

function Interruptor({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <div className="min-w-0">
        <p className="text-sm text-txt">{label}</p>
        <p className="mt-0.5 text-xs leading-4 text-subtle">{hint}</p>
      </div>
      <Toggle checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

function Grupo({ titulo, children }: { titulo: string; children: React.ReactNode }) {
  return (
    <fieldset className="min-w-0">
      <legend className="eyebrow text-subtle">{titulo}</legend>
      <div className="mt-1 divide-y divide-line">{children}</div>
    </fieldset>
  );
}

// ---------------- Resultado ----------------

function FilaPrecio({ label, valor, fuerte, children }: { label: React.ReactNode; valor: string; fuerte?: boolean; children?: React.ReactNode }) {
  return (
    <div className={cx('py-1', fuerte && 'mt-1 border-t border-line pt-2')}>
      <div className={cx('flex items-baseline justify-between gap-3', fuerte ? 'text-base font-semibold text-txt' : 'text-sm text-sub')}>
        <span className="min-w-0">{label}</span>
        <span className="tnum shrink-0">{valor}</span>
      </div>
      {children}
    </div>
  );
}

function Resumen({
  r,
  planId,
  precio,
  etiquetaModulo,
}: {
  r: NecesidadesResultado;
  planId: string | null;
  precio: NecesidadesPrecio | null;
  etiquetaModulo: (key: string) => string;
}) {
  const plan = r.planes.find((p) => p.id === planId) ?? null;
  const esRecomendado = planId === r.recomendado.planId;
  const c = r.cuota;
  const cuota: { label: string; valor: string }[] = [
    { label: 'CPU', valor: fmtNucleos(c.cpuCores) },
    { label: 'Memoria', valor: fmtCapacidad(c.memoryMb) },
    { label: 'Disco', valor: fmtCapacidad(c.diskMb) },
    { label: 'Proyectos', valor: String(c.maxProjects) },
    { label: 'Servicios', valor: String(c.maxServices) },
    { label: 'Personas', valor: String(c.maxMembers) },
  ];
  return (
    <>
      <p className="text-xl font-semibold text-txt">{r.recomendado.aMedida ? 'A medida' : plan ? `Plan ${plan.name}` : 'Sin plan'}</p>
      {r.recomendado.aMedida && plan && <p className="mt-0.5 text-sm text-sub">A partir del plan {plan.name}</p>}
      <p className="mt-1.5 text-xs leading-5 text-sub">
        {esRecomendado ? r.recomendado.motivo : 'Plan elegido por ti. También cubre todas las necesidades.'}
      </p>

      <div className="mt-4">
        <p className="eyebrow text-subtle">Precio al mes</p>
        {precio ? (
          <div className="mt-1">
            <FilaPrecio
              label={precio.descuentoPct > 0 ? `Cuota del plan, con un ${fmtNum(precio.descuentoPct)} % de descuento` : 'Cuota del plan'}
              valor={fmtMoney(precio.cuotaMensualCents, precio.moneda)}
            >
              {plan?.interval === 'yearly' && (
                <p className="text-micro text-subtle">Pago anual de {fmtMoney(plan.priceCents, plan.currency)}; se muestra su equivalente mensual.</p>
              )}
            </FilaPrecio>
            {precio.ia && (
              <FilaPrecio label="IA estimada" valor={fmtMoney(precio.ia.cents, precio.moneda)}>
                {precio.ia.detalle.length > 0 && (
                  <ul className="mt-0.5 flex flex-col gap-0.5 text-micro text-subtle">
                    {precio.ia.detalle.map((d, i) => (
                      <li key={i}>{d}</li>
                    ))}
                  </ul>
                )}
              </FilaPrecio>
            )}
            <FilaPrecio label="Total sin IVA" valor={fmtMoney(precio.baseCents, precio.moneda)} />
            <FilaPrecio label={`IVA (${fmtNum(precio.ivaPct)} %)`} valor={fmtMoney(precio.ivaCents, precio.moneda)} />
            <FilaPrecio label="Total con IVA" valor={fmtMoney(precio.totalCents, precio.moneda)} fuerte />
            {precio.nota && (
              <p className="mt-2 flex gap-1.5 text-xs leading-5 text-sub">
                <Info size={13} className="mt-[3px] shrink-0 text-subtle" aria-hidden />
                {precio.nota}
              </p>
            )}
          </div>
        ) : (
          <p className="mt-1 text-xs leading-5 text-subtle">
            {plan ? `Precio del plan: ${fmtMoney(plan.mensualCents, plan.currency)} al mes, sin IVA.` : 'No hay un precio de referencia en el catálogo de planes.'}
          </p>
        )}
      </div>

      <div className="mt-4">
        <p className="eyebrow text-subtle">Cuota necesaria</p>
        <dl className="mt-1.5 grid grid-cols-3 gap-x-3 gap-y-2.5">
          {cuota.map((q) => (
            <div key={q.label} className="min-w-0">
              <dt className="text-xs text-subtle">{q.label}</dt>
              <dd className="tnum text-sm font-medium text-txt">{q.valor}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-2 text-xs leading-5 text-subtle">
          {r.recomendado.aMedida
            ? 'Esta cuota se fijará a medida en la cuenta.'
            : plan
              ? `El plan ${plan.name} la cubre: la cuenta heredará la cuota del plan.`
              : 'La cuenta usará la cuota mínima.'}
        </p>
      </div>

      {(r.modulos.length > 0 || r.modulosRecomendados.length > 0) && (
        <div className="mt-4 flex flex-col gap-1 text-xs leading-5">
          {r.modulos.length > 0 && (
            <p className="text-sub">
              <span className="font-medium text-txt">Módulos necesarios:</span> {r.modulos.map(etiquetaModulo).join(', ')}.
            </p>
          )}
          {r.modulosRecomendados.length > 0 && (
            <p className="text-subtle">
              <span className="font-medium text-sub">Recomendados:</span> {r.modulosRecomendados.map(etiquetaModulo).join(', ')}.
            </p>
          )}
        </div>
      )}
    </>
  );
}

function ComoSeCalcula({ r, trafico }: { r: NecesidadesResultado; trafico: TraficoNivel }) {
  const celda = 'px-3 py-1.5 text-right';
  return (
    <section>
      <h3 className="text-sm font-semibold text-txt">Cálculo de la cuota</h3>
      {r.explicacion.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1.5 text-sm leading-5 text-sub">
          {r.explicacion.map((linea, i) => (
            <li key={i} className="flex gap-2">
              <span aria-hidden className="mt-2 h-1 w-1 shrink-0 rounded-full bg-subtle" />
              <span className="min-w-0">{linea}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 overflow-x-auto rounded-lg border border-line">
        <table className="w-full min-w-[480px] text-left text-xs">
          <caption className="sr-only">Desglose de la cuota por tipo de pieza</caption>
          <thead className="bg-surface2 text-subtle">
            <tr>
              <th scope="col" className="px-3 py-1.5 font-medium">Pieza</th>
              <th scope="col" className={cx(celda, 'font-medium')}>Cantidad</th>
              <th scope="col" className={cx(celda, 'font-medium')}>CPU</th>
              <th scope="col" className={cx(celda, 'font-medium')}>Memoria</th>
              <th scope="col" className={cx(celda, 'font-medium')}>Disco</th>
              <th scope="col" className={cx(celda, 'font-medium')}>Servicios</th>
            </tr>
          </thead>
          <tbody className="tnum">
            {r.desglose.map((d) => (
              <tr key={d.concepto} className="border-t border-line/60">
                <th scope="row" className="px-3 py-1.5 font-normal text-txt">{d.concepto}</th>
                <td className={cx(celda, 'text-sub')}>{d.cantidad}</td>
                <td className={cx(celda, 'text-sub')}>{fmtNum(d.cpuCores)}</td>
                <td className={cx(celda, 'text-sub')}>{fmtCapacidad(d.memoryMb)}</td>
                <td className={cx(celda, 'text-sub')}>{fmtCapacidad(d.diskMb)}</td>
                <td className={cx(celda, 'text-sub')}>{d.servicios}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="tnum">
            <tr className="border-t border-line">
              <th scope="row" className="px-3 py-1.5 font-medium text-sub">Suma</th>
              <td className={celda} />
              <td className={cx(celda, 'text-sub')}>{fmtNum(r.base.cpuCores)}</td>
              <td className={cx(celda, 'text-sub')}>{fmtCapacidad(r.base.memoryMb)}</td>
              <td className={cx(celda, 'text-sub')}>{fmtCapacidad(r.base.diskMb)}</td>
              <td className={cx(celda, 'text-sub')}>{r.base.servicios}</td>
            </tr>
            <tr className="border-t border-line bg-surface2/50">
              <th scope="row" className="px-3 py-1.5 font-semibold text-txt">Cuota propuesta</th>
              <td className={celda} />
              <td className={cx(celda, 'font-semibold')}>{fmtNum(r.cuota.cpuCores)}</td>
              <td className={cx(celda, 'font-semibold')}>{fmtCapacidad(r.cuota.memoryMb)}</td>
              <td className={cx(celda, 'font-semibold')}>{fmtCapacidad(r.cuota.diskMb)}</td>
              <td className={cx(celda, 'font-semibold')}>{r.cuota.maxServices}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="mt-2 text-xs leading-5 text-subtle">
        CPU en núcleos. Con tráfico {TRAFICO_NOMBRE[trafico]}, el consumo de cada pieza se multiplica por {fmtNum(r.factorTrafico)}. La cuota
        propuesta añade un margen del {fmtNum(r.margenPct)} % sobre la suma para absorber picos.
      </p>
    </section>
  );
}

function Planes({
  r,
  planId,
  onElegir,
}: {
  r: NecesidadesResultado;
  planId: string | null;
  onElegir: (id: string) => void;
}) {
  const grupo = useId();
  const cubren = r.planes.filter((p) => p.cubre).length;
  return (
    <section>
      <h3 className="text-sm font-semibold text-txt">Planes del catálogo</h3>
      <p className="mt-0.5 text-xs leading-5 text-subtle">
        {r.planes.length === 0
          ? 'No hay planes activos en el catálogo.'
          : r.recomendado.aMedida
            ? 'Ningún plan cubre todas las necesidades. Se indica lo que le falta a cada uno.'
            : cubren > 1
              ? 'Puedes elegir cualquier plan que cubra las necesidades.'
              : 'Solo un plan cubre todas las necesidades.'}
      </p>
      {r.planes.length === 0 ? (
        <EmptyState compact title="Sin planes en el catálogo" description="La cuenta se creará con una cuota a medida. Puedes crear planes en «Planes»." />
      ) : (
        <div className="mt-2 overflow-hidden rounded-lg border border-line">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Precio y cobertura de cada plan</caption>
            <thead className="bg-surface2 text-subtle">
              <tr>
                <th scope="col" className="px-3 py-1.5 font-medium">Plan</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">Al mes</th>
                <th scope="col" className="px-3 py-1.5 font-medium">Cobertura</th>
              </tr>
            </thead>
            <tbody>
              {r.planes.map((p) => {
                const elegido = p.id === planId;
                const recomendado = p.id === r.recomendado.planId;
                return (
                  <tr key={p.id} className={cx('border-t border-line/60 align-top', elegido && !r.recomendado.aMedida && 'bg-acc/[.07]')}>
                    <td className="px-3 py-2">
                      <label className={cx('flex items-start gap-2', p.cubre && !r.recomendado.aMedida ? 'cursor-pointer' : 'cursor-default')}>
                        <input
                          type="radio"
                          name={grupo}
                          checked={elegido && !r.recomendado.aMedida}
                          disabled={!p.cubre || r.recomendado.aMedida}
                          onChange={() => onElegir(p.id)}
                          className="mt-px h-4 w-4 shrink-0 accent-acc disabled:opacity-40"
                        />
                        <span className="min-w-0">
                          <span className="block text-sm font-medium text-txt">{p.name}</span>
                          {recomendado && (
                            <Chip size="sm" tone="info" className="mt-1">
                              {r.recomendado.aMedida ? 'Más cercano' : 'Recomendado'}
                            </Chip>
                          )}
                        </span>
                      </label>
                    </td>
                    <td className="tnum px-3 py-2 text-right text-sub">
                      <span className="block whitespace-nowrap text-txt">{fmtMoney(p.mensualCents, p.currency)}</span>
                      {p.discountPct > 0 && <span className="block text-micro text-subtle">−{fmtNum(p.discountPct)} %</span>}
                      {p.interval === 'yearly' && <span className="block text-micro text-subtle">pago anual</span>}
                    </td>
                    <td className="px-3 py-2">
                      {p.cubre ? (
                        <StatusBadge tone="ok" label="Cubre todo" />
                      ) : (
                        <ul className="flex flex-col gap-1 leading-4 text-sub">
                          {p.faltas.map((f, i) => (
                            <li key={`${f.campo}${i}`}>
                              <span className="font-medium text-txt">{CAMPO_LABEL[f.campo]}:</span> necesita {f.necesita}, incluye {f.incluye}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ---------------- Calculadora ----------------

export function CalculadoraNecesidades({
  inicial,
  onApply,
  onCancel,
  aplicarLabel = 'Usar esta propuesta',
  cancelarLabel = 'Cancelar',
}: {
  /** Entrada con la que arrancar (p. ej. la última usada, para retocarla). */
  inicial?: NecesidadesEntrada;
  onApply: (propuesta: PropuestaCuenta, entrada: NecesidadesEntrada) => void;
  onCancel?: () => void;
  aplicarLabel?: string;
  cancelarLabel?: string;
}) {
  const [entrada, setEntrada] = useState<NecesidadesEntrada>(inicial ?? ENTRADA_INICIAL);
  const [elegido, setElegido] = useState<string | null>(null);
  const set = <K extends keyof NecesidadesEntrada>(k: K, v: NecesidadesEntrada[K]) => setEntrada((e) => ({ ...e, [k]: v }));

  // Cada pulsación de +/− cambiaba la consulta: con la espera se agrupan, y
  // mientras tanto se sigue viendo el último resultado bueno.
  const consulta = useDebounced(entrada, 300);
  const vacia = sinPiezas(entrada);
  const calculo = useQuery({
    queryKey: ['necesidades', consulta],
    queryFn: () => api.post<NecesidadesResultado>('/necesidades/calcular', consulta),
    enabled: !sinPiezas(consulta),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    // Un 400 de validación no se arregla repitiendo la petición.
    retry: false,
  });
  // Los módulos del plan de partida hacen falta para la propuesta a medida; las
  // etiquetas de los módulos, para no enseñar claves internas.
  const planes = useQuery({ queryKey: ['plans'], queryFn: () => api.get<{ plans: Plan[] }>('/plans'), staleTime: 60_000 });
  const modulos = useQuery({ queryKey: ['modules'], queryFn: () => api.get<{ modules: ModuleDef[] }>('/modules'), staleTime: 300_000 });

  const r = vacia ? undefined : calculo.data;
  const recalculando = !vacia && (consulta !== entrada || calculo.isFetching);
  const planId = r ? planElegido(r, elegido) : null;
  const precio = r ? precioDe(r, planId) : null;
  const propuesta = useMemo(() => (r ? construirPropuesta(r, planId, planes.data?.plans) : null), [r, planId, planes.data?.plans]);
  const etiquetas = useMemo(() => new Map((modulos.data?.modules ?? []).map((m) => [m.key, m.label])), [modulos.data?.modules]);
  const etiquetaModulo = (key: string) => etiquetas.get(key) ?? key;

  const auto = proyectosAutomaticos(entrada);
  const nombreElegido = r
    ? r.recomendado.aMedida
      ? 'Cuota a medida'
      : `Plan ${r.planes.find((p) => p.id === planId)?.name ?? ''}`.trim()
    : null;

  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-6 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-5">
          <Grupo titulo="Servicios y almacenamiento">
            <Contador label="Webs estáticas" hint="HTML, CSS y JavaScript sin servidor" nombre="webs estáticas" value={entrada.webs} onChange={(v) => set('webs', v)} />
            <Contador label="Aplicaciones o API" hint="Node, Python, Go, PHP u otros" nombre="aplicaciones" value={entrada.apps} onChange={(v) => set('apps', v)} />
            <Contador label="Bots y procesos" hint="Tareas en segundo plano, sin web" nombre="bots y procesos" value={entrada.workers} onChange={(v) => set('workers', v)} />
            <Contador label="WordPress" hint="Incluye su base de datos MySQL" nombre="WordPress" value={entrada.wordpress} onChange={(v) => set('wordpress', v)} />
            <Contador label="Bases de datos" hint="PostgreSQL, MySQL o MongoDB" nombre="bases de datos" value={entrada.basesDatos} onChange={(v) => set('basesDatos', v)} />
            <Contador label="Cachés" hint="Redis u otra caché en memoria" nombre="cachés" value={entrada.caches} onChange={(v) => set('caches', v)} />
            <Contador
              label="Almacenamiento (GB)"
              hint="Archivos, además de las bases de datos"
              nombre="almacenamiento"
              value={entrada.almacenamientoGb}
              step={5}
              max={10_000}
              onChange={(v) => set('almacenamientoGb', v)}
            />
          </Grupo>

          <Grupo titulo="Uso previsto">
            <div className="py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <p className="text-sm text-txt">Tráfico</p>
                <Segmented size="sm" label="Tráfico" options={TRAFICO} value={entrada.trafico} onChange={(v) => set('trafico', v)} />
              </div>
              <p className="mt-1 text-xs leading-4 text-subtle">{TRAFICO_AYUDA[entrada.trafico]}</p>
            </div>
            <Contador label="Personas con acceso" hint="Usuarios del cliente en el panel" nombre="personas con acceso" value={entrada.usuarios} min={1} onChange={(v) => set('usuarios', v)} />
            <Contador
              label="Proyectos"
              nombre="proyectos"
              value={entrada.proyectos ?? auto}
              min={1}
              onChange={(v) => set('proyectos', v)}
              hint={
                entrada.proyectos === null ? (
                  'Automático: uno por web o aplicación'
                ) : (
                  <button type="button" onClick={() => set('proyectos', null)} className="text-acc-soft hover:underline">
                    Calcular automáticamente
                  </button>
                )
              }
            />
          </Grupo>

          <Grupo titulo="Servicios adicionales">
            <Interruptor label="Dominios propios" hint="Con certificado TLS automático" checked={entrada.dominiosPropios} onChange={(v) => set('dominiosPropios', v)} />
            <Interruptor label="Correo" hint="Buzones con el dominio del cliente" checked={entrada.correo} onChange={(v) => set('correo', v)} />
            <Interruptor label="Copias de seguridad" hint="De las bases de datos" checked={entrada.copias} onChange={(v) => set('copias', v)} />
            <div>
              <Interruptor
                label="Inteligencia artificial"
                hint="Consumo de modelos de IA con cargo a la cuenta"
                checked={entrada.ia !== null}
                onChange={(v) => set('ia', v ? { millonesEntrada: 1, millonesSalida: 1 } : null)}
              />
              {entrada.ia && (
                <div className="grid grid-cols-2 gap-3 pb-3">
                  <Field label="Tokens de entrada" hint="Millones al mes">
                    <NumberInput
                      className="input tnum"
                      min={0}
                      step={0.5}
                      inputMode="decimal"
                      value={entrada.ia.millonesEntrada}
                      onChange={(v) => setEntrada((e) => (e.ia ? { ...e, ia: { ...e.ia, millonesEntrada: Math.max(0, v) } } : e))}
                    />
                  </Field>
                  <Field label="Tokens de salida" hint="Millones al mes">
                    <NumberInput
                      className="input tnum"
                      min={0}
                      step={0.5}
                      inputMode="decimal"
                      value={entrada.ia.millonesSalida}
                      onChange={(v) => setEntrada((e) => (e.ia ? { ...e, ia: { ...e.ia, millonesSalida: Math.max(0, v) } } : e))}
                    />
                  </Field>
                </div>
              )}
            </div>
          </Grupo>
        </div>

        {/* En escritorio el resumen acompaña al formulario mientras se baja. */}
        <aside className="min-w-0 sm:sticky sm:top-4 sm:self-start" aria-label="Propuesta">
          <div className="rounded-xl border border-line bg-bg p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="eyebrow text-subtle">
                {!r ? 'Propuesta' : r.recomendado.aMedida ? 'Propuesta' : planId === r.recomendado.planId ? 'Plan recomendado' : 'Plan elegido'}
              </p>
              <span role="status" className="flex h-4 items-center gap-1 text-xs text-subtle">
                {recalculando && r && (
                  <>
                    <Loader2 size={12} className="animate-spin" aria-hidden /> Calculando…
                  </>
                )}
              </span>
            </div>
            {vacia ? (
              <EmptyState
                compact
                className="px-0 py-6"
                title="Sin servicios indicados"
                description="Añade al menos una web, una aplicación o una base de datos para calcular la cuota y el plan."
              />
            ) : calculo.isError ? (
              <ErrorState
                compact
                className="px-0 py-6"
                title="No se ha podido calcular la propuesta"
                error={calculo.error}
                onRetry={() => calculo.refetch()}
                retrying={calculo.isFetching}
              />
            ) : !r ? (
              <div className="flex flex-col gap-2.5" aria-busy="true">
                <Skeleton className="h-6 w-32" />
                <Skeleton className="h-3 w-full" />
                <Skeleton className="mt-3 h-24 w-full" />
                <Skeleton className="mt-1 h-16 w-full" />
              </div>
            ) : (
              <div className={cx('transition-opacity duration-150', recalculando && 'opacity-60')}>
                <Resumen r={r} planId={planId} precio={precio} etiquetaModulo={etiquetaModulo} />
              </div>
            )}
          </div>
        </aside>
      </div>

      {r && !calculo.isError && (
        <div className={cx('flex flex-col gap-6 transition-opacity duration-150', recalculando && 'opacity-60')}>
          <ComoSeCalcula r={r} trafico={consulta.trafico} />
          <Planes r={r} planId={planId} onElegir={setElegido} />
        </div>
      )}

      {r?.recomendado.aMedida && planes.isError && (
        <p className="text-xs text-err" role="alert">
          No se han podido cargar los módulos del plan de partida. Vuelve a abrir la calculadora para aplicar la propuesta.
        </p>
      )}

      {/* Pie fijo: en móvil el resumen queda muy arriba, y el plan y el precio
          tienen que verse junto al botón que los aplica. En escritorio quien
          se desplaza es la capa del diálogo, que tiene 16px de relleno: con
          bottom-0 el pie se quedaba por encima del borde y el contenido
          asomaba por debajo. */}
      <div className="sticky bottom-0 z-10 -mx-5 -mb-5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-line bg-surface px-5 py-3 sm:-bottom-4 sm:rounded-b-2xl max-sm:safe-b max-sm:[--pb:0.75rem]">
        <p className="min-w-0 text-xs text-sub">
          {nombreElegido && precio ? (
            <>
              <span className="font-medium text-txt">{nombreElegido}</span>
              {/* A medida, el precio es el del plan de partida: la ampliación no
                  tiene precio en el catálogo, así que es un mínimo. */}
              <span className="tnum">
                , {r?.recomendado.aMedida ? 'desde ' : ''}
                {fmtMoney(precio.totalCents, precio.moneda)} al mes con IVA
              </span>
            </>
          ) : nombreElegido ? (
            <span className="font-medium text-txt">{nombreElegido}</span>
          ) : (
            'Completa los datos para ver la propuesta.'
          )}
        </p>
        <div className="ml-auto flex shrink-0 gap-2">
          {onCancel && (
            <Button variant="ghost" onClick={onCancel}>
              {cancelarLabel}
            </Button>
          )}
          <Button onClick={() => propuesta && onApply(propuesta, entrada)} disabled={!propuesta || recalculando}>
            {aplicarLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
