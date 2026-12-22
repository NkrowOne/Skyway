import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../../api';
import { FichaEncargo, RASGO, RasgoEncargo, TIPO, TipoEncargo } from '../../encargosweb';
import type { QuoteListResponse } from '../../negocio';
import { Button, Field, Modal } from '../ui';

/** Crea el encargo de un presupuesto aceptado. Uno por presupuesto: el servidor rechaza el segundo. */
export function NuevoEncargo({ open, onClose, onCreado }: { open: boolean; onClose: () => void; onCreado: (id: string) => void }) {
  const [quoteId, setQuoteId] = useState('');
  const [titulo, setTitulo] = useState('');
  const [tipo, setTipo] = useState<TipoEncargo>('web');
  const [rasgos, setRasgos] = useState<RasgoEncargo[]>([]);
  const aceptados = useQuery({ queryKey: ['quotes', 'accepted', ''], queryFn: () => api.get<QuoteListResponse>('/quotes?status=accepted'), enabled: open });
  const presupuestos = aceptados.data?.quotes ?? [];

  const crear = useMutation({
    mutationFn: () => api.post<{ encargo: FichaEncargo }>('/encargos-web', { quoteId, titulo: titulo.trim(), tipo, rasgos }),
    onSuccess: ({ encargo }) => {
      setQuoteId('');
      setTitulo('');
      setTipo('web');
      setRasgos([]);
      onCreado(encargo.id);
    },
  });

  return (
    <Modal open={open} onClose={onClose} title="Crear encargo">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (quoteId && titulo.trim()) crear.mutate();
        }}
      >
        <Field
          label="Presupuesto aceptado"
          hint="La construcción empieza después de anotar el cobro."
          error={aceptados.isError ? 'No se han podido cargar los presupuestos.' : aceptados.isSuccess && presupuestos.length === 0 ? 'No hay presupuestos aceptados.' : null}
        >
          <select className="input" value={quoteId} onChange={(e) => setQuoteId(e.target.value)} disabled={presupuestos.length === 0}>
            <option value="">Elige un presupuesto</option>
            {presupuestos.map((q) => (
              <option key={q.id} value={q.id}>
                {q.number} · {q.customerName}
                {q.paidAt ? '' : ' (sin cobrar)'}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Título" hint="Visible para el cliente y para los equipos. Sin datos personales.">
          <input className="input" value={titulo} onChange={(e) => setTitulo(e.target.value)} maxLength={120} />
        </Field>
        <Field label="Tipo">
          <select className="input" value={tipo} onChange={(e) => setTipo(e.target.value as TipoEncargo)}>
            {Object.entries(TIPO).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <fieldset>
          <legend className="text-sm">Características</legend>
          <p className="mb-2 text-xs text-subtle">Con cualquiera de ellas, el encargo exige también la revisión de Ciberseguridad y de Legal.</p>
          <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
            {(Object.keys(RASGO) as RasgoEncargo[]).map((r) => (
              <label key={r} className="flex min-h-9 items-center gap-2 text-sm">
                <input type="checkbox" checked={rasgos.includes(r)} onChange={(e) => setRasgos((x) => (e.target.checked ? [...x, r] : x.filter((y) => y !== r)))} />
                {RASGO[r]}
              </label>
            ))}
          </div>
        </fieldset>
        {crear.isError && (
          <p role="alert" className="text-sm text-err">
            {(crear.error as Error).message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="submit" loading={crear.isPending} disabled={!quoteId || !titulo.trim()}>
            Crear encargo
          </Button>
        </div>
      </form>
    </Modal>
  );
}
