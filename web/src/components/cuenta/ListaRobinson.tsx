import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { api } from '../../api';
import { fmtNum, timeAgo } from '../../utils';
import { useSinGuardar } from '../ajustes/PaginaPestanas';
import { Pasos } from '../ajustes/Seccion';
import { Button, ConfirmModal, ErrorState, Field, Skeleton, StatusBadge, useToast } from '../ui';

interface EstadoRobinson {
  configurada: boolean;
  problema: string | null;
  comprobadaEn: number | null;
  consultasAnio: number;
  topeAnual: number;
}

const CLAVE = ['lista-robinson'];
const RUTA = '/captacion-admin/lista-robinson';
const SUSCRIPCION = 'https://www.listarobinson.es/enterprise/subscription-method';

/** Las dos claves de la Lista Robinson. Solo se escriben: el servidor las guarda cifradas y nunca las devuelve. */
export function ListaRobinson() {
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<EstadoRobinson>(RUTA) });
  const d = q.data;
  return (
    <section id="lista-robinson" className="card scroll-mt-20">
      <div className="border-b border-line px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold">Lista Robinson</h2>
          {d && <StatusBadge tone={d.problema ? 'err' : d.configurada ? 'ok' : 'neutral'} label={d.problema ? 'Con errores' : d.configurada ? 'Conectada' : 'Sin configurar'} />}
        </div>
        <p className="mt-0.5 text-xs leading-5 text-subtle">Skyway consulta esta lista antes de enviar un correo a un negocio cuyo titular es una persona física. Si la dirección está inscrita, el correo no se envía.</p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se ha podido cargar la Lista Robinson" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !d ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <Formulario estado={d} />
      )}
    </section>
  );
}

function Formulario({ estado }: { estado: EstadoRobinson }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [claveAcceso, setClaveAcceso] = useState('');
  const [secreto, setSecreto] = useState('');
  const [quitando, setQuitando] = useState(false);
  useSinGuardar(!!(claveAcceso.trim() || secreto.trim()));
  const hecho = (texto: string) => (r: EstadoRobinson) => {
    queryClient.setQueryData(CLAVE, r);
    void queryClient.invalidateQueries({ queryKey: ['conexiones'] });
    setClaveAcceso('');
    setSecreto('');
    setQuitando(false);
    toast(texto, 'ok');
  };
  const onError = (err: Error) => toast(err.message, 'err');
  const guardar = useMutation({
    mutationFn: () => api.put<EstadoRobinson>(RUTA, { claveAcceso: claveAcceso.trim(), secreto: secreto.trim() }),
    onSuccess: hecho('Claves comprobadas y guardadas'),
    onError,
  });
  const quitar = useMutation({ mutationFn: () => api.del<EstadoRobinson>(RUTA), onSuccess: hecho('Claves eliminadas'), onError });
  const completas = !!claveAcceso.trim() && !!secreto.trim();
  const ejemplo = (texto: string) => (estado.configurada ? '•••• (escribe para reemplazar)' : texto);
  return (
    <form
      className="flex flex-col gap-3.5 px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (completas) guardar.mutate();
      }}
    >
      <ConfirmModal
        open={quitando}
        onClose={() => setQuitando(false)}
        onConfirm={() => quitar.mutate()}
        loading={quitar.isPending}
        title="Eliminar las claves de la Lista Robinson"
        message="Sin estas claves, no se enviarán correos a negocios cuyo titular sea una persona física. Las consultas ya realizadas se conservan."
        confirmLabel="Eliminar claves"
      />
      {estado.problema && (
        <p role="alert" className="text-xs leading-5 text-err">
          {estado.problema}
        </p>
      )}
      <Pasos puesta={estado.configurada} clave="la clave">
        <li>
          Abre{' '}
          <a href={SUSCRIPCION} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-acc-soft hover:underline">
            «Suscripción» en la Lista Robinson <ExternalLink size={11} aria-hidden />
          </a>
          .
        </li>
        <li>Copia aquí la clave de acceso y el secreto. Si generas otros, los anteriores dejan de ser válidos.</li>
      </Pasos>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Clave de acceso">
          <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={ejemplo('AKIA…')} value={claveAcceso} onChange={(e) => setClaveAcceso(e.target.value)} />
        </Field>
        <Field label="Secreto">
          <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={ejemplo('Secreto')} value={secreto} onChange={(e) => setSecreto(e.target.value)} />
        </Field>
      </div>
      <p className="text-xs leading-5 text-subtle">Las dos claves se guardan cifradas y no vuelven a mostrarse.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" type="submit" loading={guardar.isPending} disabled={!completas}>
          Comprobar y guardar
        </Button>
        {estado.configurada && (
          <Button size="sm" type="button" variant="ghost" className="text-err hover:bg-err/[.1]" onClick={() => setQuitando(true)}>
            Eliminar claves
          </Button>
        )}
      </div>
      {estado.configurada && (
        <p className="border-t border-line pt-3 text-xs text-subtle">
          Consultas de este año: <span className="tabular-nums text-sub">{fmtNum(estado.consultasAnio)} de {fmtNum(estado.topeAnual)}</span>
          {estado.comprobadaEn !== null && `. Última respuesta: ${timeAgo(estado.comprobadaEn)}`}
        </p>
      )}
    </form>
  );
}
