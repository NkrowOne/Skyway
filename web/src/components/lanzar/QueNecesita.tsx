import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Minus, PackageOpen, Plus, Search, Trash2, Zap } from 'lucide-react';
import { Button, EmptyState, Field } from '../ui';
import { PERIOD_LABEL, QuotePeriod, decimalTexto, eurosTexto, idLinea } from '../../negocio';
import {
  CANTIDAD_MAX,
  CATEGORIA_LABEL,
  ContextoTextos,
  Eleccion,
  Errores,
  LineaLibre,
  WorkspaceServices,
  agruparPorCategoria,
  avisoYaTiene,
  ServicioDeCatalogo,
  enSuServicio,
  hayProductosConActivacion,
  provisionDe,
  textoActiva,
} from '../../lanzamiento';
import { Product } from '../../types';
import { cx } from '../../utils';

/*
 * «Qué necesita»: el catálogo agrupado por categoría, cada producto con su
 * precio y lo que activa, cantidad con +/− y precio retocable una vez elegido;
 * más líneas libres para lo que no está en el catálogo.
 */

const BUSCADOR_DESDE = 8;

function Cantidad({ nombre, qty, onChange }: { nombre: string; qty: number; onChange: (n: number) => void }) {
  const boton = 'press flex h-8 w-8 items-center justify-center rounded-md text-sub hover:bg-surface3 hover:text-txt disabled:opacity-30 max-sm:h-10 max-sm:w-10';
  return (
    <div className="flex items-center rounded-lg border border-line bg-surface2" role="group" aria-label={`Cantidad de ${nombre}`}>
      <button type="button" className={boton} onClick={() => onChange(qty - 1)} aria-label={qty === 1 ? `Eliminar ${nombre}` : `Reducir cantidad de ${nombre}`}>
        {qty === 1 ? <Trash2 size={13} /> : <Minus size={13} />}
      </button>
      <input
        className="h-8 w-10 bg-transparent text-center text-sm tnum text-txt outline-none max-sm:h-10"
        inputMode="numeric"
        value={qty}
        aria-label={`Cantidad de ${nombre}`}
        onChange={(e) => {
          const n = Number(e.target.value.replace(/\D/g, ''));
          if (Number.isFinite(n) && n > 0) onChange(n);
        }}
      />
      <button type="button" className={boton} onClick={() => onChange(qty + 1)} disabled={qty >= CANTIDAD_MAX} aria-label={`Aumentar cantidad de ${nombre}`}>
        <Plus size={13} />
      </button>
    </div>
  );
}

function FilaProducto({
  p,
  servicio,
  eleccion,
  ctx,
  servicios,
  error,
  onCantidad,
  onPrecio,
}: {
  p: Product;
  servicio: ServicioDeCatalogo;
  eleccion: Eleccion | undefined;
  ctx: ContextoTextos;
  servicios: WorkspaceServices | null;
  error: string | null;
  onCantidad: (n: number) => void;
  onPrecio: (v: string | null) => void;
}) {
  const qty = eleccion?.qty ?? 0;
  const prov = provisionDe(p);
  const activa = textoActiva(prov, Math.max(1, qty), ctx);
  const aviso = avisoYaTiene(prov, servicios);
  const elegido = qty > 0;
  const { nombre, precio } = enSuServicio(p, servicio);
  return (
    <li className={cx('rounded-xl border p-3 transition-colors', elegido ? 'border-line2 bg-surface2' : 'border-line')}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-txt">{nombre}</p>
          <p className="mt-0.5 text-xs text-sub tnum">{precio}</p>
          {p.description && <p className="mt-1 line-clamp-2 text-xs leading-5 text-subtle">{p.description}</p>}
        </div>
        <div className="shrink-0">
          {elegido ? (
            <Cantidad nombre={p.name} qty={qty} onChange={onCantidad} />
          ) : (
            <Button variant="secondary" size="sm" onClick={() => onCantidad(1)} aria-label={`Añadir ${p.name}`}>
              <Plus size={13} /> Añadir
            </Button>
          )}
        </div>
      </div>
      {(activa || aviso) && (
        <div className="mt-2 flex flex-col gap-1">
          {activa && (
            <p className="flex items-start gap-1.5 text-xs text-acc-soft">
              <Zap size={12} className="mt-0.5 shrink-0" aria-hidden />
              <span>{activa}</span>
            </p>
          )}
          {aviso && (
            <p className="flex items-start gap-1.5 text-xs text-warn">
              <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
              <span>{aviso}</span>
            </p>
          )}
        </div>
      )}
      {elegido &&
        (eleccion?.precio == null ? (
          <button type="button" className="tap mt-2 text-xs font-medium text-sub hover:text-txt" onClick={() => onPrecio(eurosTexto(p.price_cents))}>
            Cambiar el precio
          </button>
        ) : (
          <div className="mt-3 flex flex-wrap items-end gap-x-3 gap-y-1 border-t border-line pt-3">
            <div className="w-36">
              <Field label="Precio unitario (€)" error={error}>
                <input className="input h-mini tnum" inputMode="decimal" value={eleccion.precio} aria-invalid={!!error} onChange={(e) => onPrecio(e.target.value)} autoFocus />
              </Field>
            </div>
            <button type="button" className="tap mb-2 text-xs font-medium text-acc-soft hover:underline" onClick={() => onPrecio(null)}>
              Usar precio del catálogo ({eurosTexto(p.price_cents)} €)
            </button>
          </div>
        ))}
    </li>
  );
}

function FilaLibre({ l, i, errores, onChange, onQuitar }: { l: LineaLibre; i: number; errores: Errores; onChange: (patch: Partial<LineaLibre>) => void; onQuitar: () => void }) {
  const err = (k: string) => errores[`libre.${l.id}.${k}`] ?? null;
  return (
    <li className="rounded-xl border border-line2 bg-surface2 p-3">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <Field label={`Concepto de la línea libre ${i + 1}`} error={err('label')}>
            <input
              className="input"
              maxLength={160}
              value={l.label}
              aria-invalid={!!err('label')}
              onChange={(e) => onChange({ label: e.target.value })}
              placeholder="Ej.: Migración de la web anterior"
            />
          </Field>
        </div>
        <button
          type="button"
          onClick={onQuitar}
          className="press mt-6 shrink-0 rounded-md p-2 text-subtle hover:bg-err/10 hover:text-err"
          aria-label={`Eliminar la línea libre ${i + 1}`}
          title="Eliminar línea"
        >
          <Trash2 size={14} />
        </button>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Field label="Cantidad" error={err('qty')}>
          <input className="input tnum" inputMode="decimal" value={l.qty} aria-invalid={!!err('qty')} onChange={(e) => onChange({ qty: e.target.value })} />
        </Field>
        <Field label="Precio (€)" error={err('precio')}>
          <input className="input tnum" inputMode="decimal" value={l.precio} placeholder="0,00" aria-invalid={!!err('precio')} onChange={(e) => onChange({ precio: e.target.value })} />
        </Field>
        <Field label="IVA (%)" error={err('taxRate')}>
          <input className="input tnum" inputMode="decimal" value={l.taxRate} aria-invalid={!!err('taxRate')} onChange={(e) => onChange({ taxRate: e.target.value })} />
        </Field>
        <Field label="Periodicidad">
          <select className="input" value={l.period} onChange={(e) => onChange({ period: e.target.value as QuotePeriod })}>
            {(Object.keys(PERIOD_LABEL) as QuotePeriod[]).map((k) => (
              <option key={k} value={k}>
                {PERIOD_LABEL[k]}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </li>
  );
}

export function QueNecesita({
  productos,
  elecciones,
  libres,
  errores,
  ctx,
  servicios,
  iva,
  onCantidad,
  onPrecio,
  onLibres,
}: {
  productos: Product[];
  elecciones: Record<string, Eleccion>;
  libres: LineaLibre[];
  errores: Errores;
  ctx: ContextoTextos;
  servicios: WorkspaceServices | null;
  iva: number;
  onCantidad: (productId: string, qty: number) => void;
  onPrecio: (productId: string, precio: string | null) => void;
  onLibres: (libres: LineaLibre[]) => void;
}) {
  const [busca, setBusca] = useState('');
  const filtrados = useMemo(() => {
    const t = busca.trim().toLowerCase();
    if (!t) return productos;
    return productos.filter((p) => `${p.name} ${p.service_group ?? ''} ${CATEGORIA_LABEL[p.category]} ${p.description ?? ''}`.toLowerCase().includes(t) || !!elecciones[p.id]);
  }, [busca, productos, elecciones]);
  const grupos = useMemo(() => agruparPorCategoria(filtrados), [filtrados]);
  const conActivacion = hayProductosConActivacion(productos);
  const elegidos = Object.keys(elecciones).length;

  const nuevaLibre = () => onLibres([...libres, { id: idLinea(), label: '', qty: '1', precio: '', taxRate: decimalTexto(iva), period: 'once' }]);

  return (
    <section className="card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Productos y servicios</h2>
          <p className="mt-0.5 text-xs text-subtle">{elegidos === 0 ? 'Añade los productos que contrata. Cada producto se activa automáticamente al aceptarse.' : `${elegidos} ${elegidos === 1 ? 'producto elegido' : 'productos elegidos'}`}</p>
        </div>
        {productos.length >= BUSCADOR_DESDE && (
          <label className="relative w-full sm:w-56">
            <span className="sr-only">Buscar en el catálogo</span>
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" aria-hidden />
            <input className="input h-mini pl-8" value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar en el catálogo" />
          </label>
        )}
      </div>

      <div className="flex flex-col gap-5 p-4">
        {errores.items && (
          <p role="alert" className="text-xs text-err">
            {errores.items}
          </p>
        )}

        {productos.length === 0 ? (
          <EmptyState
            compact
            icon={<PackageOpen />}
            title="El catálogo no tiene productos de precio fijo"
            description="Crea en el catálogo tus servicios (webs, hosting, correo, IA) y qué activa cada uno al contratarse. Mientras tanto puedes usar líneas libres."
            action={
              <Link to="/catalog" className="text-xs font-medium text-acc-soft hover:underline">
                Ir al catálogo
              </Link>
            }
          />
        ) : (
          <>
            {!conActivacion && (
              <p className="flex items-start gap-2 rounded-lg border border-line bg-surface2/60 px-3 py-2 text-xs leading-5 text-sub">
                <Zap size={13} className="mt-0.5 shrink-0 text-subtle" aria-hidden />
                <span>
                  Ningún producto activa servicios todavía, por lo que al aceptarse solo se facturará. Indica en el{' '}
                  <Link to="/catalog" className="text-acc-soft hover:underline">
                    catálogo
                  </Link>{' '}
                  qué activa cada uno («Al contratarlo»).
                </span>
              </p>
            )}
            {grupos.length === 0 && <p className="text-xs text-subtle">Ningún producto coincide con «{busca.trim()}».</p>}
            {grupos.map((g) => (
              <div key={g.cat}>
                <h3 className="mb-2 eyebrow text-subtle">{g.label}</h3>
                <ul className="flex flex-col gap-2">
                  {g.servicios.flatMap((s) => s.items.map((p) => (
                    <FilaProducto
                      key={p.id}
                      p={p}
                      servicio={s}
                      eleccion={elecciones[p.id]}
                      ctx={ctx}
                      servicios={servicios}
                      error={errores[`item.${p.id}`] ?? null}
                      onCantidad={(n) => onCantidad(p.id, n)}
                      onPrecio={(v) => onPrecio(p.id, v)}
                    />
                  )))}
                </ul>
              </div>
            ))}
          </>
        )}

        <div>
          {libres.length > 0 && (
            <>
              <h3 className="mb-2 eyebrow text-subtle">Líneas libres</h3>
              <ul className="mb-3 flex flex-col gap-2">
                {libres.map((l, i) => (
                  <FilaLibre
                    key={l.id}
                    l={l}
                    i={i}
                    errores={errores}
                    onChange={(patch) => onLibres(libres.map((x) => (x.id === l.id ? { ...x, ...patch } : x)))}
                    onQuitar={() => onLibres(libres.filter((x) => x.id !== l.id))}
                  />
                ))}
              </ul>
            </>
          )}
          <Button variant="outline" size="sm" onClick={nuevaLibre}>
            <Plus size={13} /> Añadir línea libre
          </Button>
        </div>
      </div>
    </section>
  );
}
