import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle } from 'lucide-react';
import { api } from '../api';
import { urlDeCorreo } from '../cuentanubimio';
import { Marca } from '../components/Marca';
import { Spinner } from '../components/ui';

/*
 * Abrir el correo con la cuenta (`/cuenta/mailway`).
 *
 * Con la sesión del panel ya abierta, pide al servidor un acceso de un solo
 * uso al correo y lleva allí el navegador, sin otra contraseña. Se llega desde
 * «Correo» en el menú o desde «Accede con tu cuenta…» en la pantalla de acceso
 * de Mailway. El acceso se pide con un POST al cargar (nunca con un GET: una
 * vista previa del enlace lo gastaría) y una sola vez aunque el efecto se
 * repita (modo estricto de React).
 */
export default function AbrirCorreoPage() {
  const pedido = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [intento, setIntento] = useState(0);

  useEffect(() => {
    document.title = 'Correo · Nubimio';
  }, []);

  useEffect(() => {
    if (pedido.current) return;
    pedido.current = true;
    api
      .post<{ url: string }>('/cuenta/mailway', {})
      .then((r) => {
        const url = urlDeCorreo(r?.url);
        if (!url) {
          setError('La respuesta del correo no es válida. Vuelve a intentarlo.');
          return;
        }
        // Sin dejar esta página en el historial: «atrás» no vuelve a pedir otro acceso.
        window.location.replace(url);
      })
      .catch((e: unknown) => {
        setError(e instanceof Error && e.message ? e.message : 'No se ha podido abrir el correo. Vuelve a intentarlo.');
      });
  }, [intento]);

  const reintentar = () => {
    pedido.current = false;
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
            <h1 className="text-base font-semibold">No se ha podido abrir el correo</h1>
            <p className="text-sm leading-5 text-sub">{error}</p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={reintentar}
                className="inline-flex h-9 items-center rounded-lg bg-acc px-4 text-sm font-semibold text-bg transition-colors hover:bg-acc-encima max-sm:h-11"
              >
                Reintentar
              </button>
              <Link
                to="/"
                className="inline-flex h-9 items-center rounded-lg border border-line px-4 text-sm font-medium text-sub transition-colors hover:bg-surface2 hover:text-txt max-sm:h-11"
              >
                Volver al panel
              </Link>
            </div>
          </div>
        ) : (
          <Spinner label="Abriendo el correo…" />
        )}
      </div>
    </div>
  );
}
