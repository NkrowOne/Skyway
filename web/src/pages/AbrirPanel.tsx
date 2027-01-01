import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle } from 'lucide-react';
import { api, ApiError } from '../api';
import { estadoDePanel, urlDePanel } from '../cuentanubimio';
import { Marca } from '../components/Marca';
import { Spinner } from '../components/ui';

/*
 * Abrir el panel de Nubimio con la cuenta (`/cuenta/panel?estado=…`).
 *
 * La web pública manda aquí a quien quiere entrar en su panel, con un `estado`
 * que ha generado ella. Con la sesión de Skyway ya abierta (y solo si es de
 * administración), se pide al servidor un acceso de un solo uso y se lleva
 * allí el navegador, con el mismo `estado` para que la web compruebe que es la
 * respuesta a lo que pidió. El acceso se pide con un POST al cargar (nunca con
 * un GET: una vista previa del enlace lo gastaría) y una sola vez aunque el
 * efecto se repita (modo estricto de React).
 */
export default function AbrirPanelPage() {
  const pedido = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // Solo se ofrece reintentar lo que puede salir bien a la segunda (un fallo
  // del servidor o de la red): sin `estado`, sin permiso o sin configurar, no.
  const [reintentable, setReintentable] = useState(true);
  const [intento, setIntento] = useState(0);

  useEffect(() => {
    document.title = 'Panel de Nubimio · Skyway';
  }, []);

  useEffect(() => {
    if (pedido.current) return;
    pedido.current = true;
    const estado = estadoDePanel(window.location.search);
    if (!estado) {
      setReintentable(false);
      setError('El enlace de acceso no es válido. Abre de nuevo el panel desde la web de Nubimio.');
      return;
    }
    api
      .post<{ url: string }>('/cuenta/panel', { state: estado })
      .then((r) => {
        const url = urlDePanel(r?.url);
        if (!url) {
          setReintentable(true);
          setError('La respuesta del servidor no es válida. Vuelve a intentarlo.');
          return;
        }
        // Sin dejar esta página en el historial: «atrás» no vuelve a pedir otro acceso.
        window.location.replace(url);
      })
      .catch((e: unknown) => {
        setReintentable(!(e instanceof ApiError) || e.status >= 500 || e.status === 429);
        setError(e instanceof Error && e.message ? e.message : 'Vuelve a intentarlo en unos minutos.');
      });
  }, [intento]);

  const reintentar = () => {
    pedido.current = false;
    setReintentable(true);
    setError(null);
    setIntento((n) => n + 1);
  };

  return (
    <div className="flex min-h-full flex-col items-center justify-center px-4 py-10">
      <div className="mb-7 flex justify-center text-txt">
        <Marca alto={28} />
      </div>
      <div className="w-full max-w-sm rounded-2xl border border-line bg-surface p-6 text-center">
        {error ? (
          <div role="alert" className="flex flex-col items-center gap-2">
            <AlertCircle size={22} className="text-err" aria-hidden />
            <h1 className="text-base font-semibold">No se ha podido abrir el panel de Nubimio</h1>
            <p className="text-sm leading-5 text-sub">{error}</p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
              {reintentable && (
                <button
                  type="button"
                  onClick={reintentar}
                  className="inline-flex h-9 items-center rounded-lg bg-acc px-4 text-sm font-semibold text-bg transition-colors hover:bg-acc-encima max-sm:h-11"
                >
                  Reintentar
                </button>
              )}
              <Link
                to="/"
                className="inline-flex h-9 items-center rounded-lg border border-line px-4 text-sm font-medium text-sub transition-colors hover:bg-surface2 hover:text-txt max-sm:h-11"
              >
                Volver a Skyway
              </Link>
            </div>
          </div>
        ) : (
          <Spinner label="Abriendo el panel de Nubimio…" />
        )}
      </div>
    </div>
  );
}
