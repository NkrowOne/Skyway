import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MailCheck } from 'lucide-react';
import { api } from '../../api';
import { fmtDate } from '../../utils';
import { ConfirmModal, ErrorState, Skeleton, Toggle, useToast } from '../ui';

interface Certificados {
  envio: boolean;
  /** `falta`: por qué lo suprimido puede seguir en algún fichero; null si está comprobado o sin comprobar todavía. */
  enEspera: { id: string; codigo: string | null; hechaEn: number; falta: string | null }[];
  /** Más de 20 días sin certificado: hay que contestar al cliente, y solo para eso sirve su correo. */
  fueraDePlazo: { id: string; codigo: string | null; pedidaEn: number; contacto: string }[];
}

const CLAVE = ['certificados-supresion'];

/*
  Envío de los certificados de supresión (`supresion.ts` del servidor). Está
  desactivado hasta que se active aquí: los certificados quedan en espera. La
  lista vive fuera de la ficha de la cuenta porque, sin facturas, la cuenta
  suprimida ya no existe.
*/
export function CertificadosSupresion() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [confirmar, setConfirmar] = useState(false);
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<Certificados>('/supresiones/certificados') });
  const cambiar = useMutation({
    mutationFn: (envio: boolean) => api.put<Certificados>('/supresiones/certificados', { envio }),
    onSuccess: (r) => {
      setConfirmar(false);
      queryClient.setQueryData(CLAVE, r);
      toast(r.envio ? 'Envío de certificados activado' : 'Envío de certificados desactivado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const d = q.data;
  return (
    <section id="certificados" className="card scroll-mt-20">
      <div className="border-b border-line px-4 py-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <MailCheck size={15} className="text-acc-soft" aria-hidden /> Certificados de supresión
        </h2>
        <p className="mt-0.5 text-xs leading-5 text-subtle">Correo que confirma al cliente la supresión de sus datos.</p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar los certificados" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !d ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-12 w-full" />
        </div>
      ) : (
        <div className="flex flex-col gap-3 p-4">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm text-txt">Envío automático</p>
              <p className="text-xs leading-5 text-subtle">
                {d.envio
                  ? 'Cada certificado se envía cuando los datos ya no están en ningún fichero del servicio.'
                  : 'Desactivado: los certificados quedan en espera. El correo del cliente se conserva hasta el envío, con un máximo de 90 días.'}
              </p>
            </div>
            {/* Activarlo envía los que esperan, y un correo enviado no se retira: se confirma. */}
            <Toggle checked={d.envio} disabled={cambiar.isPending} onChange={(v) => (v ? setConfirmar(true) : cambiar.mutate(false))} label="Envío automático de los certificados de supresión" />
          </div>
          {d.fueraDePlazo.length > 0 && (
            <div className="rounded-lg border border-line px-3 py-2">
              <p className="text-sm font-medium text-txt">Respuestas pendientes al cliente</p>
              <p className="text-xs leading-5 text-subtle">
                Llevan más de 20 días sin certificado. Contesta antes de que se cumpla un mes desde la petición, con el texto de Legal. El correo del cliente solo se puede usar para esta respuesta.
              </p>
              <ul className="mt-1 divide-y divide-line">
                {d.fueraDePlazo.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm">
                    <span className="min-w-0 break-all text-txt">
                      {c.codigo ?? c.id} · {c.contacto}
                    </span>
                    <span className="text-xs text-subtle">Petición del {fmtDate(c.pedidaEn)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {d.enEspera.length > 0 && (
            <ul className="divide-y divide-line rounded-lg border border-line">
              {d.enEspera.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 text-sm">
                  <span className="text-txt">{c.codigo ?? c.id}</span>
                  <span className="text-xs text-subtle">Datos suprimidos el {fmtDate(c.hechaEn)}. Certificado en espera.</span>
                  {c.falta && <span className="w-full text-xs leading-5 text-subtle">{c.falta}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <ConfirmModal
        open={confirmar}
        onClose={() => setConfirmar(false)}
        onConfirm={() => cambiar.mutate(true)}
        title="Activar el envío de certificados"
        message={d?.enEspera.length ? `Certificados en espera: ${d.enEspera.length}. Cada uno se enviará automáticamente cuando los datos ya no estén en ningún fichero del servicio.` : 'Los próximos certificados se enviarán automáticamente cuando los datos ya no estén en ningún fichero del servicio.'}
        confirmLabel="Activar"
        confirmVariant="primary"
        loading={cambiar.isPending}
      />
    </section>
  );
}
