import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Copy, Download, LifeBuoy, Plus, Trash2 } from 'lucide-react';
import { api, ApiError } from '../api';
import { contenidoFicheroCodigos, NOMBRE_FICHERO_CODIGOS, quedanPocos, TOTAL_CODIGOS } from '../recuperacion';
import { EstadoCodigosRecuperacion } from '../types';
import { copyToClipboard, fmtDate } from '../utils';
import { SeccionPerfil } from './SeccionPerfil';
import { Button, ConfirmModal, ErrorState, Field, Modal, useToast } from './ui';

const CLAVE = ['recovery-codes'];

/** Descarga los códigos como `.txt` generado en el navegador: no pasan por ningún servidor. */
function descargar(codigos: string[], creados: number) {
  const blob = new Blob([contenidoFicheroCodigos(codigos, fmtDate(creados))], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = NOMBRE_FICHERO_CODIGOS;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Códigos de recuperación de la cuenta: la vía para recuperarla sin depender
 * del correo ni del servidor. Los códigos solo existen en el estado de este
 * componente mientras el modal está abierto; nunca en la caché de consultas
 * ni en el almacenamiento del navegador.
 */
export function CodigosRecuperacion() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const estado = useQuery({ queryKey: CLAVE, queryFn: () => api.get<EstadoCodigosRecuperacion>('/auth/recovery-codes') });

  const [modal, setModal] = useState(false);
  const [actual, setActual] = useState('');
  const [error, setError] = useState('');
  const [generando, setGenerando] = useState(false);
  const [codigos, setCodigos] = useState<{ lista: string[]; creados: number } | null>(null);
  const [eliminar, setEliminar] = useState(false);

  const hay = (estado.data?.total ?? 0) > 0;

  const abrir = () => {
    setActual('');
    setError('');
    setCodigos(null);
    setModal(true);
  };

  const cerrar = () => {
    if (generando) return; // la respuesta trae los códigos: cerrar ahora los perdería
    setModal(false);
    setActual('');
    setCodigos(null);
  };

  // Sin useMutation a propósito: su caché conservaría los códigos en memoria tras cerrar.
  const generar = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setGenerando(true);
    try {
      const res = await api.post<{ codes: string[]; createdAt: number }>('/auth/recovery-codes', { current: actual });
      setActual('');
      setCodigos({ lista: res.codes, creados: res.createdAt });
      queryClient.invalidateQueries({ queryKey: CLAVE });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Error inesperado');
    } finally {
      setGenerando(false);
    }
  };

  const quitar = useMutation({
    mutationFn: () => api.del('/auth/recovery-codes'),
    onSuccess: () => {
      setEliminar(false);
      toast('Códigos de recuperación eliminados', 'ok');
      queryClient.invalidateQueries({ queryKey: CLAVE });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const copiar = async () => {
    if (!codigos) return;
    const ok = await copyToClipboard(codigos.lista.join('\n'));
    toast(ok ? 'Códigos copiados' : 'No se ha podido copiar al portapapeles', ok ? 'ok' : 'err');
  };

  return (
    <>
      <SeccionPerfil
        icon={<LifeBuoy size={15} />}
        iconClass="text-ok"
        title="Códigos de recuperación"
        description="Sirven para recuperar la cuenta si olvidas la contraseña, sin depender del correo ni del servidor."
        aside={
          estado.data && (
            <Button size="sm" onClick={abrir}>
              <Plus size={13} /> {hay ? 'Generar códigos nuevos' : 'Generar códigos'}
            </Button>
          )
        }
      >
        {estado.isError ? (
          <ErrorState
            compact
            className="rounded-lg border border-dashed border-line"
            title="No se ha podido cargar el estado de los códigos"
            error={estado.error}
            onRetry={() => estado.refetch()}
            retrying={estado.isFetching}
          />
        ) : !estado.data || !hay ? (
          <p className="rounded-lg border border-dashed border-line bg-bg px-4 py-5 text-center text-xs text-subtle">
            {estado.isLoading ? 'Cargando…' : 'No tienes códigos de recuperación.'}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-bg px-3.5 py-2.5">
              <p className="min-w-0 text-sm">
                <span className="tnum font-medium">
                  Quedan {estado.data.remaining} de {estado.data.total}
                </span>
                {estado.data.createdAt && <span className="text-xs text-subtle"> · generados el {fmtDate(estado.data.createdAt)}</span>}
              </p>
              <button
                onClick={() => setEliminar(true)}
                className="rounded-md p-1.5 text-subtle transition-colors hover:bg-err/[.12] hover:text-err max-sm:p-2.5"
                title="Eliminar códigos"
                aria-label="Eliminar los códigos de recuperación"
              >
                <Trash2 size={14} />
              </button>
            </div>
            {quedanPocos(estado.data.remaining) && (
              <p className="flex items-start gap-1.5 text-xs text-warn">
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                {estado.data.remaining === 0
                  ? 'Ya has usado todos los códigos. Genera otros para conservar esta vía de recuperación.'
                  : 'Quedan pocos códigos. Se recomienda generar otros.'}
              </p>
            )}
          </div>
        )}
      </SeccionPerfil>

      <Modal open={modal} onClose={cerrar} title={codigos ? 'Códigos de recuperación' : 'Generar códigos de recuperación'}>
        {codigos ? (
          <>
            <p className="text-sm text-sub">
              <strong className="text-txt">Guárdalos en un lugar seguro. No se volverán a mostrar.</strong> Cada código solo se puede usar una vez.
            </p>
            <ul className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-lg border border-line bg-bg px-3 py-3 font-mono text-xs tabular-nums sm:text-sm">
              {codigos.lista.map((c) => (
                <li key={c} className="select-all whitespace-nowrap text-txt">
                  {c}
                </li>
              ))}
            </ul>
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <Button variant="secondary" onClick={() => void copiar()}>
                <Copy size={14} /> Copiar
              </Button>
              <Button variant="secondary" onClick={() => descargar(codigos.lista, codigos.creados)}>
                <Download size={14} /> Descargar
              </Button>
              <Button onClick={cerrar}>Cerrar</Button>
            </div>
          </>
        ) : (
          <form onSubmit={generar}>
            <p className="text-sm text-sub">
              Se generarán {TOTAL_CODIGOS} códigos de un solo uso.
              {hay && ' Los códigos anteriores dejarán de ser válidos.'}
            </p>
            <div className="mt-3">
              <Field label="Contraseña actual">
                <input
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  value={actual}
                  onChange={(e) => setActual(e.target.value)}
                  required
                  autoFocus
                />
              </Field>
            </div>
            {error && (
              <p role="alert" className="mt-3 rounded-lg border border-err/30 bg-err/[.08] px-3 py-2 text-xs text-err">
                {error}
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={cerrar} disabled={generando}>
                Cancelar
              </Button>
              <Button type="submit" loading={generando} disabled={!actual}>
                {hay ? 'Generar códigos nuevos' : 'Generar códigos'}
              </Button>
            </div>
          </form>
        )}
      </Modal>

      <ConfirmModal
        open={eliminar}
        onClose={() => setEliminar(false)}
        onConfirm={() => quitar.mutate()}
        title="Eliminar códigos de recuperación"
        message="Los códigos que conservas dejarán de ser válidos para recuperar la cuenta."
        loading={quitar.isPending}
      />
    </>
  );
}
