import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Eye, FileText, Inbox, Receipt } from 'lucide-react';
import { api } from '../api';
import { ActividadTab } from '../components/cuenta/ActividadTab';
import { EnLinea, useParametro } from '../components/listas';
import { EmptyState, ErrorState, Skeleton, StatusBadge, Tabs } from '../components/ui';
import { estadoPresupuesto, type QuoteStatus } from '../negocio';
import { fmtDate, fmtMoney, type Tone } from '../utils';

type Situacion = 'activa' | 'suspendida' | 'cancelada' | 'terminada' | 'por_terminar';

interface Factura {
  id: string;
  numero: string | null;
  estado: string;
  concepto: string;
  emitida: number | null;
  vence: number | null;
  vencida: boolean;
  totalCents: number;
  pendienteCents: number;
  moneda: string;
  transferenciaAvisada: boolean;
  cargoPrevisto: { fecha: number; enCurso: boolean } | null;
}

interface Presupuesto {
  id: string;
  numero: string;
  titulo: string;
  estado: QuoteStatus;
  unaVezCents: number;
  mesCents: number;
  anioCents: number;
  moneda: string;
  valido: number | null;
  /** El pago inicial de un presupuesto aceptado, mientras falte. */
  porPagarCents: number;
  transferenciaAvisada: boolean;
}

/** Respuesta de `GET /api/admin/vista/:ws/resumen` (server/src/vistacliente.ts). */
interface Vista {
  cuenta: { id: string; nombre: string; plan: string | null; desde: number | null; situacion: Situacion };
  porPagar: { cents: number; vencidoCents: number; moneda: string };
  altas: { id: string; negocio: string; tipo: string; dominio: string | null; terminada: boolean; pasosPendientes: number }[];
  proyectos: { id: string; nombre: string; servicios: { id: string; nombre: string; clase: string; estado: string; dominios: string[] }[] }[];
  dominios: { dominio: string; caduca: number | null }[];
  cuotas: { id: string; nombre: string; cantidad: number; unidadCents: number; periodo: string; estado: string; primerCobro: number | null }[];
  facturas: Factura[];
  presupuestos: Presupuesto[];
  solicitudes: { id: string; numero: string | null; clase: string; asunto: string; estado: string; fecha: number }[];
}

// Los rótulos son los del Área de clientes (`src/lib/clientes/textos.ts`, en la web de Nubimio).
const SERVICIO: Record<string, [Tone, string]> = {
  running: ['ok', 'En marcha'],
  stopped: ['neutral', 'Detenido'],
  suspendido: ['err', 'Suspendido'],
  terminado: ['neutral', 'Terminado'],
  failed: ['err', 'Con errores'],
  deploying: ['info', 'Publicando'],
};
const CLASE: Record<string, string> = { web: 'Web', app: 'Aplicación', database: 'Base de datos' };
const SOLICITUD: Record<string, [Tone, string]> = { new: ['info', 'Recibida'], in_progress: ['info', 'En curso'], done: ['ok', 'Resuelta'], archived: ['neutral', 'Cerrada'] };
const CLASE_SOLICITUD: Record<string, string> = { quote: 'Presupuesto', change: 'Cambio', support: 'Ayuda', other: 'Otra' };
const SITUACION: Record<Exclude<Situacion, 'activa'>, string> = {
  suspendida: 'Servicio suspendido por falta de pago',
  cancelada: 'Contrato terminado por falta de pago',
  terminada: 'Contrato terminado',
  por_terminar: 'El contrato tiene fecha de fin',
};
const PERIODO: Record<string, string> = { monthly: 'al mes', yearly: 'al año' };

const PESTANAS = [
  { key: 'resumen', label: 'Resumen' },
  { key: 'servicios', label: 'Servicios' },
  { key: 'facturas', label: 'Facturas' },
  { key: 'presupuestos', label: 'Presupuestos' },
  { key: 'ayuda', label: 'Ayuda' },
  { key: 'actividad', label: 'Actividad' },
];

// El mismo orden que `claveFactura`, en la web de Nubimio.
function estadoFactura(f: Factura): [Tone, string] {
  if (f.estado === 'paid') return ['ok', 'Pagada'];
  if (f.estado === 'void') return ['neutral', 'Anulada'];
  if (f.totalCents < 0) return ['neutral', 'Abono'];
  if (f.pendienteCents <= 0) return ['neutral', 'Sin importe pendiente'];
  if (f.cargoPrevisto) return ['info', f.cargoPrevisto.enCurso ? 'Cobro en curso' : 'Cargo previsto'];
  if (f.transferenciaAvisada) return ['info', 'Transferencia notificada'];
  return f.vencida ? ['err', 'Vencida'] : ['warn', 'Pago pendiente'];
}

function Bloque({ titulo, children }: { titulo: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <h2 className="text-base font-semibold">{titulo}</h2>
      {children}
    </section>
  );
}

const Lista = ({ children }: { children: React.ReactNode }) => <ul className="card divide-y divide-line overflow-hidden">{children}</ul>;

function Fila({ titulo, datos, cifra, estado }: { titulo: string; datos?: readonly React.ReactNode[]; cifra?: string; estado?: [Tone, string] }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-sm font-semibold [overflow-wrap:anywhere]">{titulo}</p>
        {datos && (
          <div className="mt-0.5 text-sm text-sub">
            <EnLinea datos={datos} />
          </div>
        )}
      </div>
      {(cifra || estado) && (
        <div className="flex shrink-0 items-center gap-3">
          {cifra && <span className="tnum text-sm font-semibold">{cifra}</span>}
          {estado && <StatusBadge tone={estado[0]} label={estado[1]} />}
        </div>
      )}
    </li>
  );
}

function FilaFactura({ f }: { f: Factura }) {
  const fecha = f.cargoPrevisto ? `Cargo el ${fmtDate(f.cargoPrevisto.fecha)}` : f.pendienteCents > 0 && f.vence ? `${f.vencida ? 'Venció' : 'Vence'} el ${fmtDate(f.vence)}` : f.emitida ? fmtDate(f.emitida) : '';
  return <Fila titulo={f.concepto || `Factura ${f.numero ?? ''}`} datos={[f.concepto ? f.numero : '', fecha]} cifra={fmtMoney(f.pendienteCents > 0 ? f.pendienteCents : f.totalCents, f.moneda)} estado={estadoFactura(f)} />;
}

function FilaPresupuesto({ q }: { q: Presupuesto }) {
  const importes = [
    q.unaVezCents > 0 && fmtMoney(q.unaVezCents, q.moneda),
    q.mesCents > 0 && `${fmtMoney(q.mesCents, q.moneda)} al mes`,
    q.anioCents > 0 && `${fmtMoney(q.anioCents, q.moneda)} al año`,
  ];
  const e = estadoPresupuesto(q.estado, false);
  const porPagar = q.porPagarCents > 0;
  const estado: [Tone, string] = !porPagar ? [e.tone, e.label] : q.transferenciaAvisada ? ['info', 'Transferencia notificada'] : ['warn', 'Pago pendiente'];
  return <Fila titulo={q.titulo || `Presupuesto ${q.numero}`} datos={[q.titulo ? q.numero : '', ...importes, q.estado === 'sent' && q.valido ? `Válido hasta el ${fmtDate(q.valido)}` : '']} cifra={porPagar ? fmtMoney(q.porPagarCents, q.moneda) : undefined} estado={estado} />;
}

function Servicios({ v, max }: { v: Vista; max?: number }) {
  const todos = v.proyectos.flatMap((p) => p.servicios.map((s) => ({ ...s, proyecto: p.nombre })));
  // En el resumen, los que fallan delante, como en el Área.
  const falla = (e: string) => Number(e === 'failed' || e === 'suspendido');
  const lista = max ? [...todos].sort((a, b) => falla(b.estado) - falla(a.estado)).slice(0, max) : todos;
  if (lista.length === 0) return <p className="card px-4 py-3 text-sm text-sub">Todavía no hay servicios en la cuenta.</p>;
  return (
    <Lista>
      {lista.map((s) => (
        <Fila key={s.id} titulo={s.nombre || s.proyecto} datos={[CLASE[s.clase] ?? '', ...s.dominios]} estado={SERVICIO[s.estado] ?? ['neutral', 'Sin datos']} />
      ))}
    </Lista>
  );
}

function Resumen({ v }: { v: Vista }) {
  const porAprobar = v.presupuestos.filter((q) => q.estado === 'sent' || q.porPagarCents > 0);
  const porPagar = v.facturas.filter((f) => f.pendienteCents > 0 && !f.cargoPrevisto);
  const altas = v.altas.filter((a) => !a.terminada);
  return (
    <div className="flex flex-col gap-7">
      <Bloque titulo="Pendiente">
        {porAprobar.length + porPagar.length === 0 ? (
          <p className="card px-4 py-3 text-sm text-sub">Sin asuntos pendientes.</p>
        ) : (
          <Lista>
            {porPagar.map((f) => (
              <FilaFactura key={f.id} f={f} />
            ))}
            {porAprobar.map((q) => (
              <FilaPresupuesto key={q.id} q={q} />
            ))}
          </Lista>
        )}
      </Bloque>
      {altas.length > 0 && (
        <Bloque titulo="Puesta en marcha">
          <Lista>
            {altas.map((a) => (
              <Fila
                key={a.id}
                titulo={a.negocio}
                datos={[a.tipo === 'correo' ? 'Correo' : 'Web', a.dominio]}
                estado={a.pasosPendientes > 0 ? ['warn', a.pasosPendientes === 1 ? '1 paso por completar' : `${a.pasosPendientes} pasos por completar`] : ['info', 'En preparación']}
              />
            ))}
          </Lista>
        </Bloque>
      )}
      <Bloque titulo="Estado de los servicios">
        <Servicios v={v} max={3} />
      </Bloque>
    </div>
  );
}

const Vacio = ({ icono, titulo }: { icono: React.ReactNode; titulo: string }) => (
  <div className="card">
    <EmptyState compact icon={icono} title={titulo} />
  </div>
);

/**
 * La cuenta como la ve su propietario en el Área de clientes, solo para mirar: aquí no hay
 * ningún botón que haga algo en su nombre (docs/FUNCIONALIDAD.md §6.9.6).
 */
export default function VistaClientePage() {
  const { id = '' } = useParams();
  const [pedida, setPestana] = useParametro('tab');
  const pestana = PESTANAS.some((p) => p.key === pedida) ? pedida : 'resumen';
  // Cada petición es una apertura en la auditoría: no se repite sola mientras se cambia de pestaña.
  const q = useQuery({ queryKey: ['vista-cliente', id], queryFn: () => api.get<Vista>(`/admin/vista/${encodeURIComponent(id)}/resumen`), staleTime: 5 * 60_000 });
  const v = q.data;

  return (
    <div className="mx-auto max-w-[56.25rem] px-4 py-7 sm:px-8 sm:py-8">
      <Link to={`/workspaces/${id}`} className="mb-4 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-txt max-sm:-mt-2 max-sm:mb-2 max-sm:py-2">
        <ArrowLeft size={13} /> Volver a la cuenta
      </Link>
      <div role="note" className="sticky top-3 z-10 mb-6 flex items-start gap-2.5 rounded-xl border border-info/40 bg-info-fondo px-4 py-3 text-sm max-sm:top-16">
        <Eye size={16} className="mt-0.5 shrink-0 text-info" aria-hidden />
        <p>
          <strong className="font-semibold">Vista del cliente, solo lectura.</strong> El correo, los documentos y los mensajes no se muestran.
        </p>
      </div>
      {q.isLoading && (
        <div className="flex flex-col gap-4" aria-busy>
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      )}
      {q.isError && (
        <div className="card">
          <ErrorState title="No se ha podido cargar la vista del cliente" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
        </div>
      )}
      {v && (
        <>
          <header className="mb-5">
            <h1 className="text-2xl font-semibold [overflow-wrap:anywhere]">{v.cuenta.nombre}</h1>
            <div className="mt-1 text-sm text-sub">
              <EnLinea datos={[v.cuenta.plan ? `Plan: ${v.cuenta.plan}` : '', v.cuenta.desde ? `Cliente desde el ${fmtDate(v.cuenta.desde)}` : '']} />
            </div>
          </header>
          {v.cuenta.situacion !== 'activa' && (
            <p className="mb-5 rounded-xl border border-warn/30 bg-warn/[.09] px-4 py-2.5 text-sm font-medium text-warn">{SITUACION[v.cuenta.situacion]}</p>
          )}
          <Tabs enPagina tabs={PESTANAS} active={pestana} onChange={(t) => setPestana(t === 'resumen' ? '' : t)} className="mb-6" />
          <div key={pestana} className="tab-in">
            {pestana === 'resumen' && <Resumen v={v} />}
            {pestana === 'servicios' && (
              <div className="flex flex-col gap-7">
                <Bloque titulo="Servicios">
                  <Servicios v={v} />
                </Bloque>
                {v.dominios.length > 0 && (
                  <Bloque titulo="Dominios">
                    <Lista>
                      {v.dominios.map((d) => (
                        <Fila key={d.dominio} titulo={d.dominio} datos={d.caduca ? [`Caduca el ${fmtDate(d.caduca)}`] : undefined} />
                      ))}
                    </Lista>
                  </Bloque>
                )}
                {v.cuotas.length > 0 && (
                  <Bloque titulo="Cuotas">
                    <Lista>
                      {v.cuotas.map((c) => (
                        <Fila
                          key={c.id}
                          titulo={c.cantidad > 1 ? `${c.nombre} (${c.cantidad})` : c.nombre}
                          datos={c.primerCobro ? [`Primer cobro el ${fmtDate(c.primerCobro)}`] : undefined}
                          cifra={`${fmtMoney(c.unidadCents * c.cantidad, v.porPagar.moneda)} ${PERIODO[c.periodo] ?? ''} + IVA`}
                        />
                      ))}
                    </Lista>
                  </Bloque>
                )}
              </div>
            )}
            {pestana === 'facturas' &&
              (v.facturas.length === 0 ? (
                <Vacio icono={<Receipt />} titulo="Todavía no hay facturas" />
              ) : (
                <div className="flex flex-col gap-3">
                  {v.porPagar.cents > 0 && (
                    <p className="tnum text-sm">
                      Pendiente de pago: <strong className="font-semibold">{fmtMoney(v.porPagar.cents, v.porPagar.moneda)}</strong>
                      {v.porPagar.vencidoCents > 0 && <span className="text-err"> ({fmtMoney(v.porPagar.vencidoCents, v.porPagar.moneda)} vencidos)</span>}
                    </p>
                  )}
                  <Lista>
                    {v.facturas.map((f) => (
                      <FilaFactura key={f.id} f={f} />
                    ))}
                  </Lista>
                </div>
              ))}
            {pestana === 'presupuestos' &&
              (v.presupuestos.length === 0 ? (
                <Vacio icono={<FileText />} titulo="Todavía no hay presupuestos" />
              ) : (
                <Lista>
                  {v.presupuestos.map((x) => (
                    <FilaPresupuesto key={x.id} q={x} />
                  ))}
                </Lista>
              ))}
            {pestana === 'ayuda' &&
              (v.solicitudes.length === 0 ? (
                <Vacio icono={<Inbox />} titulo="Todavía no hay solicitudes" />
              ) : (
                <Lista>
                  {v.solicitudes.map((s) => (
                    <Fila key={s.id} titulo={s.asunto || CLASE_SOLICITUD[s.clase] || 'Solicitud'} datos={[s.numero, CLASE_SOLICITUD[s.clase] ?? '', fmtDate(s.fecha)]} estado={SOLICITUD[s.estado] ?? ['neutral', 'Sin datos']} />
                  ))}
                </Lista>
              ))}
            {pestana === 'actividad' && <ActividadTab workspaceId={id} isAdmin={false} ruta={`/admin/vista/${encodeURIComponent(id)}/actividad`} />}
          </div>
        </>
      )}
    </div>
  );
}
