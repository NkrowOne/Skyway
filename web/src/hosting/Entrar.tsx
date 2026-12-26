import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api';
import { CodigoPendiente, PasoCodigo, fraseDelCodigo, pasoDeAcceso, textoReenvio, useCodigoAcceso } from '../components/CodigoAcceso';
import { Me } from '../types';
import { loginWithPasskey, passkeysSupported } from '../webauthn';
import { Marca, usePaginaPropia } from './HostingApp';
import { Boton } from './piezas';

/**
 * Entrada del panel sencillo. Quien llega a `/web` sin sesión entra aquí, con
 * el mismo aspecto que el resto de «Skyway Web», y se queda en `/web`: no pasa
 * por el inicio de sesión del panel principal.
 */
export default function Entrar() {
  usePaginaPropia('Skyway Web · Nubimio');
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [codigo, setCodigo] = useState<CodigoPendiente | null>(null);
  const [restablecer, setRestablecer] = useState(false);
  const [entrando, setEntrando] = useState<'clave' | 'passkey' | null>(null);

  // La misma consulta que ya ha hecho App: dice si el servidor puede enviar el enlace por correo.
  const recuperacion = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 }).data?.recuperacion?.enlacePorCorreo ?? false;

  const entrar = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setEntrando('clave');
    try {
      const r = await api.post<{ codigo?: CodigoPendiente }>('/auth/login', { email, password });
      if (r.codigo) setCodigo(r.codigo);
      // Vacía la caché: App vuelve a preguntar quién es y pinta el panel.
      else queryClient.clear();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se ha podido iniciar sesión. Vuelve a intentarlo.');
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
        setError(err instanceof ApiError ? err.message : 'No se ha podido utilizar la llave de acceso.');
      }
    } finally {
      setEntrando(null);
    }
  };

  return (
    <div className="mw">
      <main className="mx-auto flex min-h-full max-w-[25rem] flex-col justify-center px-5 py-10">
        {/* Firma sobre el papel, fuera de la tarjeta, como en el acceso del panel. */}
        <div className="mw-marca mb-6 justify-center">
          <Marca grande />
        </div>
        {codigo ? (
          <ConCodigo
            {...pasoDeAcceso}
            inicial={codigo}
            alEntrar={() => queryClient.clear()}
            alVolver={(motivo) => {
              setCodigo(null);
              setPassword('');
              setError(motivo ?? '');
            }}
          />
        ) : restablecer ? (
          <Restablecer correo={email} alVolver={() => setRestablecer(false)} />
        ) : (
          <form onSubmit={entrar} className="mw-tarjeta flex flex-col gap-4" style={{ padding: 28 }}>
            <h1 className="mw-h2 mb-1 text-center">Iniciar sesión</h1>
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
              Iniciar sesión
            </Boton>
            {recuperacion && (
              <button type="button" className="mw-enlace mx-auto" onClick={() => setRestablecer(true)} disabled={entrando !== null}>
                Restablecer la contraseña
              </button>
            )}
            {passkeysSupported() && (
              <button type="button" className="mw-enlace mx-auto" onClick={conPasskey} disabled={entrando !== null}>
                Usar llave de acceso
              </button>
            )}
          </form>
        )}
      </main>
    </div>
  );
}

/** El enlace por correo para elegir otra contraseña. La respuesta es la misma exista o no la cuenta. */
function Restablecer({ correo, alVolver }: { correo: string; alVolver: () => void }) {
  const [email, setEmail] = useState(correo);
  const [error, setError] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [enviado, setEnviado] = useState(false);

  const enviar = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setEnviando(true);
    try {
      await api.post('/auth/recovery-link', { email });
      setEnviado(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se ha podido enviar el enlace. Vuelve a intentarlo.');
    } finally {
      setEnviando(false);
    }
  };

  return (
    <form onSubmit={enviar} className="mw-tarjeta flex flex-col gap-4" style={{ padding: 28 }}>
      <h1 className="mw-h2 mb-1 text-center">{enviado ? 'Revisa tu correo' : 'Restablecer la contraseña'}</h1>
      {enviado ? (
        <p role="status" className="text-center" style={{ margin: 0, overflowWrap: 'anywhere' }}>
          Si hay una cuenta con {email}, recibirás un enlace en unos minutos. Caduca en 2 horas.
        </p>
      ) : (
        <>
          <p className="text-center" style={{ margin: 0 }}>
            Te enviaremos un enlace para elegir una contraseña nueva.
          </p>
          <label className="mw-campo">
            <span className="mw-etiqueta">Correo electrónico</span>
            <input className="mw-input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus />
          </label>
          {error && (
            <p className="mw-aviso mw-aviso-mal" role="alert" style={{ margin: 0 }}>
              {error}
            </p>
          )}
          <Boton type="submit" variante="principal" cargando={enviando}>
            Enviar el enlace
          </Boton>
        </>
      )}
      <button type="button" className="mw-enlace mx-auto" onClick={alVolver}>
        Volver
      </button>
    </form>
  );
}

/** El segundo paso, con las piezas de este panel. */
function ConCodigo(props: PasoCodigo<CodigoPendiente>) {
  const c = useCodigoAcceso(props);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void c.comprobar(c.codigo);
      }}
      className="mw-tarjeta flex flex-col gap-4"
      style={{ padding: 28 }}
    >
      <h1 className="mw-h2 mb-1 text-center">Confirma que eres tú</h1>
      <p role="status" className="text-center" style={{ margin: 0 }}>
        {fraseDelCodigo(c.pendiente)}
      </p>
      <label className="mw-campo">
        <span className="mw-etiqueta">Código de 6 cifras</span>
        <input
          className="mw-input text-center tabular-nums"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={c.codigo}
          onChange={(e) => c.escribir(e.target.value)}
          required
          autoFocus
        />
      </label>
      <label className="flex cursor-pointer items-center gap-2">
        <input type="checkbox" checked={c.recordar} onChange={(e) => c.setRecordar(e.target.checked)} />
        No volver a solicitarlo en este equipo durante 30 días
      </label>
      {c.error && (
        <p className="mw-aviso mw-aviso-mal" role="alert" style={{ margin: 0 }}>
          {c.error}
        </p>
      )}
      <Boton type="submit" variante="principal" cargando={c.ocupado === 'comprobar'} disabled={c.codigo.length !== 6}>
        Acceder
      </Boton>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" className="mw-enlace" onClick={() => props.alVolver()}>
          Volver
        </button>
        <button type="button" className="mw-enlace tabular-nums" onClick={() => void c.reenviar()} disabled={c.espera > 0 || c.ocupado !== null}>
          {textoReenvio(c.espera)}
        </button>
      </div>
    </form>
  );
}
