import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Building2, ChevronDown, Search } from 'lucide-react';
import { api } from '../../api';
import { COUNTRY_OPTIONS } from '../../countries';
import { Button, ErrorState, Field, Segmented, Skeleton } from '../ui';
import { ClienteNuevo, Errores, EstadoLanzamiento } from '../../lanzamiento';
import { Workspace } from '../../types';
import { cx } from '../../utils';

/*
 * «Para quién»: cliente nuevo (sus datos; lo fiscal, plegado) o una cuenta que
 * ya existe (buscador). Con `?workspace=<id>` la cuenta llega elegida.
 */

const MAX_RESULTADOS = 6;

function normal(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function ParaQuien({
  estado,
  errores,
  onModo,
  onCuenta,
  onCliente,
}: {
  estado: EstadoLanzamiento;
  errores: Errores;
  onModo: (m: EstadoLanzamiento['modo']) => void;
  onCuenta: (id: string) => void;
  onCliente: (patch: Partial<ClienteNuevo>) => void;
}) {
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: () => api.get<{ workspaces: Workspace[] }>('/workspaces'), staleTime: 30_000 });
  const [busca, setBusca] = useState('');
  const [fiscalAbierto, setFiscalAbierto] = useState(false);
  const c = estado.cliente;
  const err = (k: string) => errores[k] ?? null;

  const cuentas = useMemo(() => [...(workspaces.data?.workspaces ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'es')), [workspaces.data]);
  const resultados = useMemo(() => {
    const t = normal(busca.trim());
    const lista = t ? cuentas.filter((w) => normal(`${w.name} ${w.slug} ${w.billing_email ?? ''} ${w.contact_name ?? ''}`).includes(t)) : cuentas;
    return lista.slice(0, MAX_RESULTADOS);
  }, [busca, cuentas]);
  const elegida = cuentas.find((w) => w.id === estado.workspaceId) ?? null;
  // Lo fiscal se abre solo si ya tiene algo escrito o un error.
  const fiscalVisible = fiscalAbierto || !!(c.taxId || c.address || err('customer.taxId') || err('customer.address') || err('customer.country'));

  return (
    <section className="card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h2 className="text-base font-semibold">Cliente</h2>
        <Segmented
          size="sm"
          label="Tipo de cliente"
          value={estado.modo}
          onChange={onModo}
          options={[
            { key: 'nuevo', label: 'Cliente nuevo' },
            { key: 'existente', label: 'Cliente existente' },
          ]}
        />
      </div>

      {estado.modo === 'nuevo' ? (
        <div className="flex flex-col gap-3 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Nombre o razón social" error={err('customer.name')}>
              <input
                className="input"
                value={c.name}
                maxLength={160}
                aria-invalid={!!err('customer.name')}
                onChange={(e) => onCliente({ name: e.target.value })}
                placeholder="Ej.: Acme S.L."
                autoComplete="organization"
              />
            </Field>
            <Field label="Correo electrónico" error={err('customer.email')} hint="Dirección a la que se envían el presupuesto y el acceso a su cuenta.">
              <input
                className="input"
                type="email"
                autoCapitalize="none"
                autoComplete="off"
                maxLength={200}
                value={c.email}
                aria-invalid={!!err('customer.email')}
                onChange={(e) => onCliente({ email: e.target.value })}
                placeholder="Ej.: nombre@empresa.com"
              />
            </Field>
            <Field label="Persona de contacto" error={err('customer.contactName')}>
              <input className="input" maxLength={120} value={c.contactName} onChange={(e) => onCliente({ contactName: e.target.value })} />
            </Field>
            <Field label="Teléfono" error={err('customer.phone')}>
              <input className="input" type="tel" maxLength={40} value={c.phone} onChange={(e) => onCliente({ phone: e.target.value })} />
            </Field>
          </div>
          <button
            type="button"
            className="tap flex w-fit items-center gap-1.5 text-xs font-medium text-sub hover:text-txt"
            aria-expanded={fiscalVisible}
            onClick={() => setFiscalAbierto(!fiscalVisible)}
          >
            <ChevronDown size={13} className={cx('transition-transform', fiscalVisible && 'rotate-180')} aria-hidden />
            Datos fiscales (opcional: el cliente los puede indicar al aceptar)
          </button>
          {fiscalVisible && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="NIF / CIF" error={err('customer.taxId')}>
                <input className="input" maxLength={40} value={c.taxId} onChange={(e) => onCliente({ taxId: e.target.value })} />
              </Field>
              <Field label="País" error={err('customer.country')}>
                <select className="input" value={c.country} onChange={(e) => onCliente({ country: e.target.value })}>
                  {COUNTRY_OPTIONS.map((o) => (
                    <option key={o.code} value={o.code}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="sm:col-span-2">
                <Field label="Domicilio fiscal" error={err('customer.address')}>
                  <textarea className="input min-h-14" maxLength={400} value={c.address} onChange={(e) => onCliente({ address: e.target.value })} />
                </Field>
              </div>
            </div>
          )}
        </div>
      ) : elegida ? (
        <div className="flex items-center justify-between gap-3 p-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-surface2 text-acc-soft">
              <Building2 size={16} aria-hidden />
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">{elegida.name}</p>
              <p className="truncate text-xs text-subtle">{elegida.billing_email || elegida.contact_name || elegida.slug}</p>
            </div>
          </div>
          <Button variant="secondary" size="sm" onClick={() => onCuenta('')}>
            Cambiar
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2 p-4">
          {workspaces.isError ? (
            <ErrorState compact title="No se han podido cargar las cuentas" error={workspaces.error} onRetry={() => workspaces.refetch()} retrying={workspaces.isFetching} />
          ) : (
            <>
              {estado.workspaceId && workspaces.data && (
                <p role="alert" className="text-xs text-err">
                  La cuenta indicada no existe. Elige otra.
                </p>
              )}
              <label className="relative block">
                <span className="sr-only">Buscar una cuenta</span>
                <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" aria-hidden />
                <input
                  className="input pl-8"
                  value={busca}
                  onChange={(e) => setBusca(e.target.value)}
                  placeholder="Buscar por nombre, correo o contacto"
                  aria-invalid={!!err('workspaceId')}
                  autoComplete="off"
                />
              </label>
              {err('workspaceId') && <p className="text-xs text-err">{err('workspaceId')}</p>}
              {workspaces.isLoading ? (
                <div className="flex flex-col gap-1.5" aria-busy>
                  <Skeleton className="h-11 w-full" />
                  <Skeleton className="h-11 w-full" />
                </div>
              ) : cuentas.length === 0 ? (
                <p className="px-1 py-3 text-xs text-subtle">Todavía no hay cuentas de cliente. Elige «Cliente nuevo».</p>
              ) : resultados.length === 0 ? (
                <p className="px-1 py-3 text-xs text-subtle">Ninguna cuenta coincide con «{busca.trim()}».</p>
              ) : (
                <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
                  {resultados.map((w) => (
                    <li key={w.id}>
                      <button
                        type="button"
                        onClick={() => onCuenta(w.id)}
                        className="press flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-surface2"
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium text-txt">{w.name}</span>
                          <span className="block truncate text-xs text-subtle">{w.billing_email || w.slug}</span>
                        </span>
                        <span className="shrink-0 text-xs text-subtle">{w.plan?.name ?? 'Sin plan'}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {cuentas.length > MAX_RESULTADOS && resultados.length === MAX_RESULTADOS && (
                <p className="px-1 text-micro text-subtle">Se muestran {MAX_RESULTADOS}. Escribe para acotar la búsqueda.</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
