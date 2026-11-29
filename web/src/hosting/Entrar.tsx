import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api';
import { loginWithPasskey, passkeysSupported } from '../webauthn';
import { Marca, usePaginaPropia } from './HostingApp';
import { Boton } from './piezas';

/**
 * Entrada del panel sencillo. Quien llega a `/webs` sin sesión entra aquí, con
 * el mismo aspecto que el resto de «Skyway Web», y se queda en `/webs`: no pasa
 * por el inicio de sesión del panel principal.
 */
export default function Entrar() {
  usePaginaPropia('Skyway Web');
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
      // Vacía la caché: App vuelve a preguntar quién es y pinta el panel.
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
      <main className="mx-auto flex min-h-full max-w-[400px] flex-col justify-center px-5 py-10">
        <form onSubmit={entrar} className="mw-tarjeta flex flex-col gap-4" style={{ padding: 28 }}>
          <div className="mb-2 flex flex-col items-center gap-3 text-center">
            <div className="mw-marca">
              <Marca grande />
            </div>
            <h1 className="mw-h2">Iniciar sesión</h1>
          </div>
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
        </form>
      </main>
    </div>
  );
}
