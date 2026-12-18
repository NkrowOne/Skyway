import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { Eye, EyeOff, Fingerprint, KeyRound, ShieldCheck, TerminalSquare, Users2 } from 'lucide-react';
import { api, ApiError } from '../api';
import { destinoTrasAcceder } from '../cuentanubimio';
import { Marca } from '../components/Marca';
import { Button, CopyButton, Field, Modal } from '../components/ui';
import { cx } from '../utils';
import { loginWithPasskey, passkeysSupported } from '../webauthn';

/**
 * Recuperación de acceso honesta para una plataforma auto-alojada: sin email
 * de reset (no hay proveedor de correo garantizado), tres vías reales según
 * la situación, de la más rápida a la de último recurso.
 */
function RecoveryModal({ open, onClose, onPasskey }: { open: boolean; onClose: () => void; onPasskey: (() => void) | null }) {
  const cmd = 'docker exec -it skyway node server/dist/tools/reset-password.js usuario@dominio.com';
  return (
    <Modal open={open} onClose={onClose} title="Recuperar el acceso">
      <div className="flex flex-col gap-5 text-sm leading-relaxed text-sub">
        {onPasskey && (
          <div>
            <p className="flex items-center gap-2 font-semibold text-txt">
              <Fingerprint size={14} className="text-acc-soft" />
              Acceso con passkey
            </p>
            <p className="mt-1">Si registraste una passkey, inicia sesión con ella y establece una contraseña nueva en «Seguridad».</p>
            <Button
              size="sm"
              variant="secondary"
              className="mt-2.5"
              onClick={() => {
                onClose();
                onPasskey();
              }}
            >
              <Fingerprint size={14} /> Iniciar sesión con passkey
            </Button>
          </div>
        )}
        <div>
          <p className="flex items-center gap-2 font-semibold text-txt">
            <Users2 size={14} className="text-info" />
            Otro administrador
          </p>
          <p className="mt-1">
            Otro administrador puede establecerte una contraseña nueva en <span className="text-txt">Usuarios → tu cuenta → Nueva contraseña</span>.
            Las sesiones anteriores se invalidan de inmediato.
          </p>
        </div>
        <div>
          <p className="flex items-center gap-2 font-semibold text-txt">
            <TerminalSquare size={14} className="text-warn" />
            Único administrador: desde el servidor
          </p>
          <div className="mt-2 flex items-center gap-1 rounded-lg border border-line bg-term px-3 py-2">
            <code className="min-w-0 flex-1 select-all whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-txt/90">
              <span className="mr-1.5 select-none text-subtle">$</span>
              {cmd}
            </code>
            <CopyButton value={cmd} title="Copiar comando" />
          </div>
          <p className="mt-1.5 text-xs text-subtle">
            El comando genera una contraseña temporal, cierra el resto de sesiones y queda registrado en la auditoría. Sin Docker:{' '}
            <code className="font-mono text-xs">npm run reset-password -w server -- usuario@dominio.com</code>
          </p>
        </div>
        <p className="flex items-center gap-1.5 border-t border-line pt-3 text-xs text-subtle">
          <KeyRound size={12} className="shrink-0" />
          Skyway no envía correos de restablecimiento: nadie puede solicitar un restablecimiento en tu nombre desde el exterior.
        </p>
      </div>
    </Modal>
  );
}

export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState('');
  // Cada fallo incrementa la clave de la tarjeta: la sacudida se repite aunque el mensaje no cambie.
  const [errorShake, setErrorShake] = useState(0);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pkLoading, setPkLoading] = useState(false);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Quien llegó para abrir el correo con su cuenta sigue allí tras acceder.
  const location = useLocation();

  const fail = (message: string) => {
    setError(message);
    setErrorShake((n) => n + 1);
  };

  const passkey = async () => {
    setError('');
    setPkLoading(true);
    try {
      await loginWithPasskey();
      // Limpia la caché del usuario anterior antes de entrar como el nuevo.
      queryClient.clear();
      navigate(destinoTrasAcceder(location.state));
    } catch (err) {
      // Cancelar el diálogo del navegador no es un error que mostrar.
      if ((err as DOMException)?.name !== 'NotAllowedError') {
        fail(err instanceof ApiError ? err.message : 'No se ha podido utilizar la passkey');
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
      await api.post('/auth/login', { email, password });
      // Limpia la caché del usuario anterior antes de entrar como el nuevo.
      queryClient.clear();
      navigate(destinoTrasAcceder(location.state));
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
      <div className="panel-in relative w-full max-w-[400px]">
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
            <h1 className="text-xl font-bold">Iniciar sesión</h1>
            <p className="mt-1 text-sm text-sub">Accede al panel de Skyway, la plataforma de despliegue de Nubimio</p>
          </div>
          <form onSubmit={submit} className="flex flex-col gap-4">
            <Field label="Correo electrónico">
              {/* autocomplete webauthn: el teclado del móvil ofrece la passkey guardada al tocar el campo. */}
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
            <Field
              label={
                <span className="flex w-full items-center justify-between">
                  Contraseña
                  {/* py-2 -my-2: altura táctil sin mover el rótulo de sitio. */}
                  <button
                    type="button"
                    onClick={() => setRecoveryOpen(true)}
                    className="-my-2 py-2 font-normal text-subtle transition-colors hover:text-acc-soft"
                  >
                    Recuperar el acceso
                  </button>
                </span>
              }
            >
              <div className="relative">
                <input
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
            </Field>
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
                <Fingerprint size={16} /> Iniciar sesión con passkey
              </Button>
            </>
          )}
        </div>
        <p className="mt-4 flex items-center justify-center gap-1.5 text-xs text-subtle">
          <ShieldCheck size={12} /> Intentos limitados por IP · toda la actividad se anota en el registro de actividad
        </p>
      </div>
      <RecoveryModal
        open={recoveryOpen}
        onClose={() => setRecoveryOpen(false)}
        onPasskey={passkeysSupported() ? passkey : null}
      />
    </div>
  );
}
