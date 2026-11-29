import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AppWindow } from 'lucide-react';
import { api, ApiError } from '../api';
import { loginWithPasskey, passkeysSupported } from '../webauthn';
import { usePaginaPropia } from './HostingApp';
import { Boton } from './piezas';

/**
 * Entrada del panel sencillo. Quien llega a `/webs` sin sesión entra aquí, con
 * el mismo aspecto que el resto de «Mis webs», y se queda en `/webs`: no pasa
 * por el inicio de sesión del panel de Skyway.
 */
export default function Entrar() {
  usePaginaPropia('Mis webs');
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [entrando, setEntrando] = useState<'clave' | 'passkey' | null>(null);

  const entrar = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setEntrando('clave');
    try {
      await api.post('/auth/login', { email, password });
      // Vacía la caché: App vuelve a preguntar quién es y pinta «Mis webs».
      queryClient.clear();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se ha podido entrar. Vuelve a intentarlo.');
    } finally {
      setEntrando(null);
    }
  };

  const conPasskey = async () => {
    setError('');
    setEntrando('passkey');
    try {
      await loginWithPasskey();
      queryClient.clear();
    } catch (err) {
      // Cerrar el diálogo del navegador no es un error que mostrar.
      if ((err as DOMException)?.name !== 'NotAllowedError') {
        setError(err instanceof ApiError ? err.message : 'No se ha podido utilizar la passkey.');
      }
    } finally {
      setEntrando(null);
    }
  };

  return (
    <div className="mw">
      <main className="mx-auto flex min-h-full max-w-[440px] flex-col justify-center px-5 py-10">
        <div className="mw-marca mb-6">
          <span className="mw-marca-icono" aria-hidden>
            <AppWindow size={20} />
          </span>
          Mis webs
        </div>
        <form onSubmit={entrar} className="mw-ventana">
          <div className="mw-ventana-barra">
            <span className="mw-ventana-puntos" aria-hidden>
              <i />
              <i />
              <i />
            </span>
            <span className="mw-direccion">Entrar</span>
          </div>
          <div className="mw-ventana-cuerpo">
            <h1 className="mw-h1">Entra en tus webs</h1>
            <label className="mw-campo">
              <span className="mw-etiqueta">Correo electrónico</span>
              <input
                className="mw-input"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                required
                autoFocus
              />
            </label>
            <label className="mw-campo">
              <span className="mw-etiqueta">Contraseña</span>
              <input
                className="mw-input"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            {error && (
              <p className="mw-aviso mw-aviso-mal" role="alert" style={{ margin: 0 }}>
                {error}
              </p>
            )}
            <Boton type="submit" variante="principal" cargando={entrando === 'clave'} disabled={entrando !== null}>
              Entrar
            </Boton>
            {passkeysSupported() && (
              <button type="button" className="mw-enlace mx-auto" onClick={conPasskey} disabled={entrando !== null}>
                Entrar con passkey
              </button>
            )}
          </div>
        </form>
      </main>
    </div>
  );
}
