import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { FileText, Plus } from 'lucide-react';
import { api } from '../../api';
import { QuoteListResponse } from '../../negocio';
import { QuoteRow } from './FilaPresupuesto';
import { Button, EmptyState, ErrorState, Skeleton } from '../ui';

/** Presupuestos de una cuenta, en su ficha (pestaña «Presupuestos»). */
export function PresupuestosCuenta({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  const q = useQuery({
    queryKey: ['quotes', 'cuenta', workspaceId],
    queryFn: () => api.get<QuoteListResponse>(`/quotes?workspaceId=${encodeURIComponent(workspaceId)}`),
  });
  const nuevo = () => navigate(`/quotes/new?workspace=${encodeURIComponent(workspaceId)}`);
  const quotes = q.data?.quotes ?? [];
  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h2 className="text-base font-semibold">Presupuestos</h2>
        <Button size="sm" onClick={nuevo}>
          <Plus size={13} /> Nuevo presupuesto
        </Button>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar los presupuestos" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : q.isLoading ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : quotes.length === 0 ? (
        <EmptyState compact icon={<FileText />} title="Esta cuenta no tiene presupuestos" description="Los presupuestos aceptados por el cliente y los que prepares para esta cuenta aparecerán aquí." />
      ) : (
        <div className="divide-y divide-line">
          {quotes.map((x) => (
            <QuoteRow key={x.id} q={x} showCustomer={false} />
          ))}
        </div>
      )}
    </section>
  );
}
