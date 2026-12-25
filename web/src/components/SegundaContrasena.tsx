import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api';
import { fmtDate } from '../utils';
import { ContrasenaParaGuardar, generarContrasena } from './ContrasenaCopias';
import { Button, Chip, Field, Modal, useToast } from './ui';

export interface EstadoSegundaContrasena {
  /** Contraseñas que abren las copias además de la del servidor; null si aún no se ha comprobado. */
  otras: number | null;
  etiqueta: string | null;
  desde: string | null;
}

type Operacion = 'anadir' | 'cambiar' | 'quitar';

const TITULO: Record<Operacion, string> = {
  anadir: 'Añadir una segunda contraseña',
  cambiar: 'Cambiar la segunda contraseña',
  quitar: 'Eliminar la segunda contraseña',
};
const BOTON: Record<Operacion, string> = { anadir: 'Añadir', cambiar: 'Cambiar', quitar: 'Quitar' };

/**
 * Otra contraseña para las mismas copias, por si se pierde la primera. El
 * servidor no la guarda: solo su etiqueta. Quien la añade puede leer todas las
 * copias, y por eso pide la contraseña de la cuenta.
 */
export function SegundaContrasena({ estado, bloqueo }: { estado: EstadoSegundaContrasena; bloqueo: string | null }) {
  const [operacion, setOperacion] = useState<Operacion | null>(null);
  const hay = (estado.otras ?? 0) > 0;
  const desde = estado.desde ? Date.parse(estado.desde) : NaN;

  const boton = (op: Operacion, variant: 'secondary' | 'ghost') => (
    <Button size="sm" variant={variant} onClick={() => setOperacion(op)} disabled={bloqueo !== null} title={bloqueo ?? undefined} aria-label={TITULO[op]}>
      {BOTON[op]}
    </Button>
  );

  return (
    <div>
      <h3 className="mb-1 text-sm font-semibold">Segunda contraseña</h3>
      <p className="mb-2.5 text-xs leading-5 text-subtle">
        Abre las mismas copias que la primera. Si se pierde una de las dos, la otra sigue siendo válida.
      </p>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-bg px-3.5 py-3">
        <Chip size="sm" tone={hay ? 'ok' : 'neutral'} dot>
          {hay ? 'Activada' : estado.otras === 0 ? 'Sin añadir' : 'Sin comprobar'}
        </Chip>
        {hay && (
          <span className="min-w-0 break-words text-xs text-sub">
            {estado.etiqueta ?? 'Sin etiqueta'}
            {Number.isFinite(desde) && <span className="text-subtle"> · desde el {fmtDate(desde)}</span>}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {hay ? (
            <>
              {boton('cambiar', 'secondary')}
              {boton('quitar', 'ghost')}
            </>
          ) : (
            boton('anadir', 'secondary')
          )}
        </div>
        {(estado.otras ?? 0) > 1 && (
          <p className="basis-full text-xs leading-5 text-warn">
            Hay {estado.otras} contraseñas además de la del servidor. Al cambiarla o quitarla se retiran todas.
          </p>
        )}
      </div>
      {/* Con la clave, cada vez que se abre empieza de cero: otra contraseña y nada de la anterior en memoria. */}
      <DialogoSegunda key={operacion ?? 'cerrado'} operacion={operacion} onClose={() => setOperacion(null)} />
    </div>
  );
}

function DialogoSegunda({ operacion, onClose }: { operacion: Operacion | null; onClose: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const conNueva = operacion === 'anadir' || operacion === 'cambiar';
  const [nueva] = useState(() => (conNueva ? generarContrasena() : ''));
  const [guardada, setGuardada] = useState(false);
  const [etiqueta, setEtiqueta] = useState('');
  const [actual, setActual] = useState('');
  const [error, setError] = useState('');
  const [enviando, setEnviando] = useState(false);

  // Sin useMutation a propósito: su caché conservaría las contraseñas en memoria tras cerrar.
  const enviar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!operacion) return;
    setError('');
    setEnviando(true);
    try {
      await api.post('/system/copias-externas/segunda-contrasena', {
        operacion,
        actual,
        ...(conNueva ? { contrasena: nueva, etiqueta: etiqueta.trim() } : {}),
      });
      toast('Petición enviada. El servidor aplicará el cambio en unos instantes.', 'ok');
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se ha podido enviar la petición.');
    } finally {
      setEnviando(false);
      queryClient.invalidateQueries({ queryKey: ['copiasExternas'] });
    }
  };

  return (
    <Modal open={operacion !== null} onClose={() => !enviando && onClose()} title={operacion ? TITULO[operacion] : ''} dirty={guardada}>
      <form onSubmit={enviar} className="flex flex-col gap-3">
        {operacion === 'cambiar' && <p className="text-sm text-sub">La segunda contraseña actual dejará de abrir las copias.</p>}
        {operacion === 'quitar' && (
          <p className="text-sm text-sub">
            Dejará de abrir las copias. La contraseña del servidor no cambia. Si alguien ajeno ha podido verla, quitarla no es
            suficiente: cambia también el destino de las copias por uno nuevo.
          </p>
        )}
        {conNueva && (
          <>
            <ContrasenaParaGuardar titulo="Segunda contraseña de las copias" valor={nueva} guardada={guardada} onGuardada={setGuardada}>
              Se ha generado en tu navegador y no se volverá a mostrar. Guárdala ahora en un sitio distinto de donde está la primera.
            </ContrasenaParaGuardar>
            <Field label="Etiqueta" hint="Un nombre para reconocerla. No escribas aquí la contraseña.">
              <input
                className="input"
                value={etiqueta}
                onChange={(e) => setEtiqueta(e.target.value)}
                maxLength={60}
                placeholder="Contraseña de reserva"
                autoComplete="off"
                required
              />
            </Field>
          </>
        )}
        <Field label="Contraseña de tu cuenta de Skyway">
          <input className="input" type="password" autoComplete="current-password" value={actual} onChange={(e) => setActual(e.target.value)} required />
        </Field>
        {error && (
          <p role="alert" className="rounded-lg border border-err/30 bg-err/[.08] px-3 py-2 text-xs text-err">
            {error}
          </p>
        )}
        <div className="mt-2 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={enviando}>
            Cancelar
          </Button>
          <Button
            type="submit"
            variant={operacion === 'quitar' ? 'danger' : 'primary'}
            loading={enviando}
            disabled={!actual || (conNueva && (!guardada || !etiqueta.trim()))}
          >
            {operacion ? BOTON[operacion] : ''}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
