import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { Eye, EyeOff, Fingerprint, ShieldCheck } from 'lucide-react';
import { api, ApiError } from '../api';
import { destinoTrasAcceder, fraseDeAcceso } from '../cuentanubimio';
import { CodigoAcceso, CodigoPendiente, pasoDeAcceso } from '../components/CodigoAcceso';
import { Marca } from '../components/Marca';
import { RecuperarAcceso } from '../components/RecuperarAcceso';
import { Button, Field } from '../components/ui';
import { Me } from '../types';
import { cx } from '../utils';
import { loginWithPasskey, passkeysSupported } from '../webauthn';

export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState('');
  // Cada fallo incrementa la clave de la tarjeta: la sacudida se repite aunque el mensaje no cambie.
  const [errorShake, setErrorShake] = useState(0);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  // Cambia en cada apertura: el modal empieza vacío y no conserva lo escrito.
  const [recoveryKey, setRecoveryKey] = useState(0);
  const [loading, setLoading] = useState(false);
  const [pkLoading, setPkLoading] = useState(false);
  const [codigo, setCodigo] = useState<CodigoPendiente | null>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Quien llegó para abrir el correo con su cuenta sigue allí tras acceder.
  const location = useLocation();
  // La misma consulta que ya ha hecho App: dice si el servidor puede enviar enlaces por correo.
  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });

  const fail = (message: string) => {
    setError(message);
    setErrorShake((n) => n + 1);
  };

  const entrar = () => {
    // Limpia la caché del usuario anterior antes de entrar como el nuevo.
    queryClient.clear();
    navigate(destinoTrasAcceder(location.state));
  };

  const passkey = async () => {
    setError('');
    setPkLoading(true);
    try {
      await loginWithPasskey();
      entrar();
    } catch (err) {
      // Cancelar el diálogo del navegador no es un error que mostrar.
      if ((err as DOMException)?.name !== 'NotAllowedError') {
        fail(err instanceof ApiError ? err.message : 'No se ha podido utilizar la llave de acceso');
      }
    } finally {
      setPkLoading(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const r = await api.post<{ codigo?: CodigoPendiente }>('/auth/login', { email, password });
      if (r.codigo) setCodigo(r.codigo);
      else entrar();
    } catch (err) {
      fail(err instanceof ApiError ? err.message : 'Error inesperado');
    } finally {
      setLoading(false);
    }
  };

  // Con scroll y alineado arriba en móvil: cuando el teclado de iOS encoge el
  // viewport, un contenedor centrado con overflow-hidden recortaba el botón de
  // entrar y no había forma de llegar a él.
  return (
    <div
      className="relative flex min-h-full items-start justify-center overflow-y-auto px-6 py-8 sm:items-center"
    >
      <div className="panel-in relative w-full max-w-[25rem]">
        {/* Firma de Nubimio sobre la noche, fuera de la tarjeta: es lo primero que se lee. */}
        <div className="mb-7 flex justify-center text-txt">
          <Marca alto={30} />
        </div>
        <div
          key={errorShake}
          className={cx(
            'rounded-2xl border border-line bg-surface px-7 py-8 max-sm:px-5',
            errorShake > 0 && 'shake',
          )}
        >
          <div className="mb-6 text-center">
            <h1 className="text-xl font-bold">
              {codigo ? (
                'Confirma que eres tú'
              ) : (
                <>
                  Cuenta <span translate="no">Nubimio</span>
                </>
              )}
            </h1>
            {!codigo && <p className="mt-1 text-sm text-sub">{fraseDeAcceso(location.state)}</p>}
          </div>
          {codigo ? (
            <CodigoAcceso
              {...pasoDeAcceso}
              boton="Acceder"
              recordable
              inicial={codigo}
              alEntrar={entrar}
              alVolver={(motivo) => {
                setCodigo(null);
                setPassword('');
                if (motivo) fail(motivo);
              }}
            />
          ) : (
            <>
              <form onSubmit={submit} className="flex flex-col gap-4">
                <Field label="Correo electrónico">
                  {/* autocomplete webauthn: el teclado del móvil ofrece la llave de acceso guardada al tocar el campo. */}
                  <input
                    className="input"
                    type="email"
                    inputMode="email"
                    autoComplete="username webauthn"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    autoFocus
                  />
                </Field>
                {/* Sin Field: su <label> envolvería el botón «Restablecer la contraseña» y el rótulo
                    «Contraseña» pasaría a nombrar ese botón, no el campo. */}
                <div className="block min-w-0">
                  <div className="mb-1.5 flex items-center justify-between gap-1.5 text-xs font-medium text-sub">
                    <label htmlFor="acceso-contrasena">Contraseña</label>
                    {/* Altura táctil sin mover el rótulo de sitio ni pisar el campo de debajo. */}
                    <button
                      type="button"
                      onClick={() => {
                        setRecoveryKey((n) => n + 1);
                        setRecoveryOpen(true);
                      }}
                      className="-mb-1.5 -mt-2.5 pb-1.5 pt-2.5 font-normal text-subtle transition-colors hover:text-acc-soft"
                    >
                      Restablecer la contraseña
                    </button>
                  </div>
                  <div className="relative">
                    <input
                      id="acceso-contrasena"
                      className="input pr-10"
                      type={showPw ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPw(!showPw)}
                      className="press absolute right-0 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg leading-none text-subtle hover:text-txt"
                      title={showPw ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                      aria-label={showPw ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                    >
                      {showPw ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>
                {error && <p className="tab-in text-sm text-err">{error}</p>}
                <Button type="submit" size="lg" loading={loading} className="w-full">
                  Iniciar sesión
                </Button>
              </form>
              {passkeysSupported() && (
                <>
                  <div className="my-4 flex items-center gap-3 text-xs text-subtle">
                    <span className="h-px flex-1 bg-line" />
                    o
                    <span className="h-px flex-1 bg-line" />
                  </div>
                  <Button variant="secondary" size="lg" loading={pkLoading} onClick={passkey} className="w-full">
                    <Fingerprint size={16} /> Usar llave de acceso
                  </Button>
                </>
          )}
          </>
          )}
        </div>
        <p className="mt-4 flex items-center justify-center gap-1.5 text-xs text-subtle">
          <ShieldCheck size={12} /> Intentos limitados por IP · toda la actividad queda en el registro de actividad
        </p>
      </div>
      <RecuperarAcceso
        key={recoveryKey}
        open={recoveryOpen}
        onClose={() => setRecoveryOpen(false)}
        onPasskey={passkeysSupported() ? passkey : null}
        enlacePorCorreo={me.data?.recuperacion?.enlacePorCorreo === true}
      />
    </div>
  );
}
