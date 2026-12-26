import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { Eye, EyeOff, Fingerprint, KeyRound, Mail, ShieldCheck, TerminalSquare, Users2 } from 'lucide-react';
import { api, ApiError } from '../api';
import { destinoTrasAcceder } from '../cuentanubimio';
import { codigoCompleto, normalizarCodigo } from '../recuperacion';
import { Button, CopyButton, Field, Modal } from './ui';

/** Campo de contraseña con el botón de mostrar u ocultar, como el del acceso. */
function CampoContrasena({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [ver, setVer] = useState(false);
  return (
    <div className="relative">
      <input
        className="input pr-10"
        type={ver ? 'text' : 'password'}
        autoComplete="new-password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required
        minLength={8}
      />
      <button
        type="button"
        onClick={() => setVer(!ver)}
        className="press absolute right-0 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg leading-none text-subtle hover:text-txt"
        title={ver ? 'Ocultar contraseña' : 'Mostrar contraseña'}
        aria-label={ver ? 'Ocultar contraseña' : 'Mostrar contraseña'}
      >
        {ver ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </div>
  );
}

function Titulo({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <p className="flex items-center gap-2 font-semibold text-txt">
      <span aria-hidden className="[&>svg]:block">
        {icon}
      </span>
      {children}
    </p>
  );
}

function AvisoError({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="tab-in rounded-lg border border-err/30 bg-err/[.08] px-3 py-2 text-xs text-err">
      {children}
    </p>
  );
}

const mensajeDe = (err: unknown) => (err instanceof ApiError ? err.message : 'Error inesperado');

/** Código de recuperación: restablece la contraseña y abre la sesión en el mismo paso. */
function ConCodigo() {
  const [email, setEmail] = useState('');
  const [codigo, setCodigo] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [enviando, setEnviando] = useState(false);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();

  const enviar = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!codigoCompleto(codigo)) {
      setError('El código tiene 16 caracteres, con el formato XXXX-XXXX-XXXX-XXXX.');
      return;
    }
    setEnviando(true);
    try {
      await api.post<{ remaining: number }>('/auth/recover', { email, code: normalizarCodigo(codigo), password });
      // La sesión ya está abierta: fuera la caché del usuario anterior y al destino.
      queryClient.clear();
      navigate(destinoTrasAcceder(location.state));
    } catch (err) {
      setError(mensajeDe(err));
    } finally {
      setEnviando(false);
    }
  };

  return (
    <form onSubmit={enviar} className="flex flex-col gap-3">
      <div>
        <Titulo icon={<KeyRound size={14} className="text-acc-soft" />}>Código de recuperación</Titulo>
        <p className="mt-1">Introduce uno de los códigos que guardaste y establece una contraseña nueva. Cada código solo se puede usar una vez.</p>
      </div>
      <Field label="Correo electrónico">
        <input
          className="input"
          type="email"
          inputMode="email"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
      </Field>
      <Field label="Código" hint="Con o sin guiones">
        <input
          className="input font-mono uppercase tracking-wide"
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="XXXX-XXXX-XXXX-XXXX"
          maxLength={32}
          value={codigo}
          onChange={(e) => setCodigo(e.target.value)}
          // Al salir del campo se ve tal como se enviará.
          onBlur={() => codigoCompleto(codigo) && setCodigo(normalizarCodigo(codigo))}
          required
        />
      </Field>
      <Field label="Contraseña nueva" hint="Mínimo 8 caracteres">
        <CampoContrasena value={password} onChange={setPassword} />
      </Field>
      {error && <AvisoError>{error}</AvisoError>}
      <Button type="submit" loading={enviando} className="w-full sm:w-auto sm:self-end">
        Restablecer y acceder
      </Button>
    </form>
  );
}

/** Enlace por correo: la respuesta es la misma exista o no la cuenta. */
function ConEnlace() {
  const [email, setEmail] = useState('');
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
      setError(mensajeDe(err));
    } finally {
      setEnviando(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div>
        <Titulo icon={<Mail size={14} className="text-info" />}>Enlace por correo</Titulo>
        <p className="mt-1">Recibe en tu correo un enlace para establecer una contraseña nueva.</p>
      </div>
      {enviado ? (
        <div role="status" className="tab-in flex flex-col gap-1.5 rounded-lg border border-line bg-bg px-3 py-2.5">
          <p className="text-txt">
            Si esa cuenta admite enlaces de restablecimiento, recibirás uno en unos minutos. Caduca en 2 horas y solo se puede usar una vez.
          </p>
          <p className="text-xs text-subtle">
            Las cuentas de administración no reciben enlaces por correo: usa un código de recuperación, una llave de acceso o el servidor.
          </p>
        </div>
      ) : (
        <form onSubmit={enviar} className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <Field label="Correo electrónico">
              <input
                className="input"
                type="email"
                inputMode="email"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </Field>
          </div>
          <Button type="submit" variant="secondary" loading={enviando} className="w-full sm:w-auto">
            Enviar enlace
          </Button>
        </form>
      )}
      {error && <AvisoError>{error}</AvisoError>}
    </div>
  );
}

/**
 * Recuperación del acceso a la cuenta Nubimio, de la vía más directa a la de
 * último recurso. Los enlaces por correo solo aparecen si el servidor puede
 * enviarlos, y nunca valen para una cuenta de administración. Quien lo abre
 * le cambia la `key` al abrirlo: lo escrito (código, contraseña) no permanece
 * para la vez siguiente.
 */
export function RecuperarAcceso({
  open,
  onClose,
  onPasskey,
  enlacePorCorreo,
}: {
  open: boolean;
  onClose: () => void;
  onPasskey: (() => void) | null;
  enlacePorCorreo: boolean;
}) {
  const cmd = 'docker exec -it skyway node server/dist/tools/reset-password.js usuario@dominio.com';
  return (
    <Modal open={open} onClose={onClose} title="Restablecer la contraseña">
      <div className="flex min-w-0 flex-col gap-5 text-sm leading-relaxed text-sub">
        {enlacePorCorreo && <ConEnlace />}
        <div className={enlacePorCorreo ? 'border-t border-line pt-5' : undefined}>
          <ConCodigo />
        </div>
        {onPasskey && (
          <div className="border-t border-line pt-5">
            <Titulo icon={<Fingerprint size={14} className="text-acc-soft" />}>Acceso con llave de acceso</Titulo>
            {/* «Mi perfil» pide la contraseña actual: sin ella, quien administra la establece en Usuarios. */}
            <p className="mt-1">
              Si registraste una llave de acceso, úsala: no necesitas la contraseña. Si administras Skyway, después puedes establecer una nueva en{' '}
              <span className="text-txt">Usuarios → tu cuenta → Nueva contraseña</span>.
            </p>
            <Button
              size="sm"
              variant="secondary"
              className="mt-2.5"
              onClick={() => {
                onClose();
                onPasskey();
              }}
            >
              <Fingerprint size={14} /> Usar llave de acceso
            </Button>
          </div>
        )}
        <div className="border-t border-line pt-5">
          <Titulo icon={<Users2 size={14} className="text-info" />}>Otro administrador</Titulo>
          <p className="mt-1">
            Otro administrador puede establecerte una contraseña nueva en <span className="text-txt">Usuarios → tu cuenta → Nueva contraseña</span>.
            Las sesiones anteriores se invalidan de inmediato.
          </p>
        </div>
        <div className="border-t border-line pt-5">
          <Titulo icon={<TerminalSquare size={14} className="text-warn" />}>Desde el servidor</Titulo>
          <p className="mt-1">Último recurso, si eres el único administrador:</p>
          <div className="mt-2 flex items-center gap-1 rounded-lg border border-line bg-term px-3 py-2">
            <code className="min-w-0 flex-1 select-all whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-txt/90">
              <span className="mr-1.5 select-none text-subtle">$</span>
              {cmd}
            </code>
            <CopyButton value={cmd} title="Copiar comando" />
          </div>
          <p className="mt-1.5 text-xs text-subtle">
            El comando genera una contraseña temporal, cierra el resto de sesiones y queda registrado en la auditoría. Sin Docker:{' '}
            <code className="break-all font-mono text-xs">npm run reset-password -w server -- usuario@dominio.com</code>
          </p>
        </div>
        <p className="flex items-start gap-1.5 border-t border-line pt-3 text-xs text-subtle">
          <ShieldCheck size={12} className="mt-0.5 shrink-0" />
          Los enlaces por correo nunca son válidos para una cuenta de administración.
        </p>
      </div>
    </Modal>
  );
}
