import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle } from 'lucide-react';
import { api, ApiError } from '../api';
import { Marca } from '../components/Marca';
import { Spinner } from '../components/ui';

/*
 * Acceso de un solo uso desde el Área de clientes (`/acceso?ticket=…`).
 *
 * El ticket se lee una vez y se borra de la dirección antes de canjearlo: no
 * debe quedar en el historial ni viajar en el Referer de lo que se abra
 * después. El canje es de un solo uso, así que se protege contra el doble
 * efecto del modo estricto de React (un segundo POST con el mismo ticket
 * fallaría y taparía el primero).
 */
export default function AccesoPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const usado = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (usado.current) return;
    usado.current = true;
    const ticket = new URLSearchParams(window.location.search).get('ticket') ?? '';
    window.history.replaceState(null, '', '/acceso');
    if (!ticket) {
      setError('El enlace de acceso no es válido.');
      return;
    }
    api
      .post('/auth/sso', { ticket })
      .then(() => {
        // La sesión es nueva: lo que hubiera en caché de antes no vale.
        queryClient.removeQueries({ queryKey: ['me'] });
        navigate('/', { replace: true });
      })
      .catch((e: unknown) => {
        const caducado = e instanceof ApiError && [400, 401, 403, 404, 410].includes(e.status);
        setError(caducado ? 'El enlace de acceso ha caducado o ya se ha utilizado. Los enlaces solo son válidos una vez y durante un minuto.' : e instanceof Error ? e.message : 'No se ha podido acceder.');
      });
  }, [navigate, queryClient]);

  return (
    <div className="flex min-h-full flex-col items-center justify-center px-4 py-10">
      <div className="mb-7 flex justify-center text-txt">
        <Marca alto={28} />
      </div>
      <div className="w-full max-w-sm rounded-2xl border border-line bg-surface p-6 text-center">
        {error ? (
          <div role="alert" className="flex flex-col items-center gap-2">
            <AlertCircle size={22} className="text-err" aria-hidden />
            <h1 className="text-base font-semibold">No se ha podido acceder</h1>
            <p className="text-sm leading-5 text-sub">{error}</p>
            <p className="text-xs leading-5 text-subtle">Vuelve al Área de clientes y solicita un enlace nuevo, o accede con tu correo electrónico y contraseña.</p>
            <Link to="/login" className="mt-3 inline-flex h-9 items-center rounded-lg bg-acc px-4 text-sm font-semibold text-bg transition-colors hover:bg-acc-encima">
              Acceder
            </Link>
          </div>
        ) : (
          <Spinner label="Accediendo…" />
        )}
      </div>
    </div>
  );
}
