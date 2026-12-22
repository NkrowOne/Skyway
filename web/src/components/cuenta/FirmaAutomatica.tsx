import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, PenLine } from 'lucide-react';
import { api } from '../../api';
import { fecha } from '../../negocio';
import { Button, ConfirmModal, ErrorState, Field, Modal, Skeleton, useToast } from '../ui';

interface Estado {
  texto: string;
  huella: string;
  plantillas: { tipo: string; titulo: string; version: string; texto: string }[];
  puedeAutorizar: boolean;
  autorizacion: { id: string; persona: string; at: number; problema: string | null } | null;
}

const CLAVE = ['firma-automatica'];

/** El texto de una plantilla: «## » abre un apartado y «- », un elemento de una lista, y «**» marca la negrita. */
function TextoPlantilla({ texto }: { texto: string }) {
  return (
    <div className="max-h-96 overflow-y-auto border-t border-line px-3 py-3 leading-6" tabIndex={0} role="region" aria-label="Texto del contrato">
      {texto.split('\n').map((l, i) =>
        l.startsWith('## ') ? (
          <h4 key={i} className="mt-4 font-semibold">
            {l.slice(3)}
          </h4>
        ) : l.trim() ? (
          <p key={i} className={l.startsWith('- ') ? 'mt-1 pl-3' : 'mt-2'}>
            {l.replace(/^- /, '– ').split('**').map((t, j) => (j % 2 ? <strong key={j}>{t}</strong> : t))}
          </p>
        ) : null,
      )}
    </div>
  );
}

/**
 * El titular autoriza una vez que su firma se añada a los contratos que los
 * clientes aceptan en línea. Pide otra vez la contraseña porque obliga a
 * Nubimio en contratos futuros; retirarla, no.
 */
export function FirmaAutomatica() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<Estado>('/documentos/firma-automatica') });
  const [abierto, setAbierto] = useState(false);
  const [retirar, setRetirar] = useState(false);
  const [clave, setClave] = useState('');

  const cerrar = () => {
    setAbierto(false);
    setClave('');
  };
  const autorizar = useMutation({
    mutationFn: () => api.post<Estado>('/documentos/firma-automatica', { clave, huella: q.data?.huella }),
    onSuccess: (r) => {
      queryClient.setQueryData(CLAVE, r);
      cerrar();
      toast('Firma automática autorizada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const quitar = useMutation({
    mutationFn: () => api.del<Estado>('/documentos/firma-automatica'),
    onSuccess: (r) => {
      queryClient.setQueryData(CLAVE, r);
      setRetirar(false);
      toast('Autorización retirada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const a = q.data?.autorizacion;
  const activa = !!a && !a.problema;
  return (
    <section id="firma-automatica" className="card scroll-mt-20">
      <div className="border-b border-line px-4 py-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <PenLine size={15} className="text-acc-soft" aria-hidden /> Firma automática de contratos
        </h2>
        <p className="mt-0.5 text-xs leading-5 text-subtle">
          Cuando un cliente acepta un presupuesto en línea, recibe su contrato de protección de datos ya firmado por Nubimio. Los contratos de despachos y de centros sanitarios, y los que tienen datos distintos, los prepara una persona.
        </p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se ha podido cargar la firma automática" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !q.data ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-12 w-full" />
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <p className="flex min-w-0 items-start gap-2 text-sm">
            {activa ? <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-ok" aria-hidden /> : a && <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />}
            <span>
              {activa
                ? `Autorizada por ${a.persona} el ${fecha(a.at)}. Referencia ${a.id}.`
                : a
                  ? `Detenida. ${a.problema}`
                  : q.data.puedeAutorizar
                    ? 'Sin autorizar. Solo tienes que hacerlo una vez.'
                    : 'Sin autorizar. Solo puede hacerlo el titular de la firma guardada.'}
            </span>
          </p>
          <div className="flex gap-2">
            {a && (
              <Button variant="outline" size="sm" onClick={() => setRetirar(true)}>
                Retirar la autorización
              </Button>
            )}
            {!activa && q.data.puedeAutorizar && (
              <Button size="sm" onClick={() => setAbierto(true)}>
                Leer y autorizar
              </Button>
            )}
          </div>
        </div>
      )}

      <Modal open={abierto} onClose={cerrar} title="Firma automática de contratos" wide>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            autorizar.mutate();
          }}
        >
          <div className="flex flex-col gap-3 text-sm leading-6">
            {q.data?.texto.split('\n\n').map((p) => <p key={p}>{p}</p>)}
          </div>
          <div className="flex flex-col gap-2 text-sm">
            <h3 className="font-semibold">Textos que autorizas</h3>
            {q.data?.plantillas.map((p) => (
              <details key={p.tipo} className="rounded-md border border-line">
                <summary className="cursor-pointer px-3 py-2.5 text-acc-soft underline underline-offset-2">
                  Leer: {p.titulo}, versión {p.version}
                </summary>
                <TextoPlantilla texto={p.texto} />
              </details>
            ))}
          </div>
          <Field label="Tu contraseña de Skyway">
            <input className="input" type="password" autoComplete="current-password" required value={clave} onChange={(e) => setClave(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={cerrar}>
              Cancelar
            </Button>
            <Button type="submit" loading={autorizar.isPending} disabled={!clave}>
              Autorizar la firma automática
            </Button>
          </div>
        </form>
      </Modal>
      <ConfirmModal
        open={retirar}
        onClose={() => setRetirar(false)}
        onConfirm={() => quitar.mutate()}
        loading={quitar.isPending}
        title="Retirar la autorización"
        message="Los contratos nuevos no llevarán tu firma hasta que vuelvas a autorizarla. Los que ya ha aceptado un cliente no cambian."
        confirmLabel="Retirar la autorización"
      />
    </section>
  );
}
