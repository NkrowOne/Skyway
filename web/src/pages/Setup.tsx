import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Eye, EyeOff, ShieldCheck } from 'lucide-react';
import { api, ApiError } from '../api';
import { MarcaSkyway } from '../components/Marca';
import { Button, Field } from '../components/ui';
import { cx } from '../utils';

export default function Setup() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState('');
  const [errorShake, setErrorShake] = useState(0);
  const [loading, setLoading] = useState(false);
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await api.post('/auth/setup', { email, password });
      await queryClient.invalidateQueries({ queryKey: ['me'] });
      navigate('/');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Error inesperado');
      setErrorShake((n) => n + 1);
    } finally {
      setLoading(false);
    }
  };

  // Con scroll y alineado arriba en móvil: cuando el teclado de iOS encoge el
  // viewport, un contenedor centrado con overflow-hidden recortaba el botón de
  // crear la cuenta y no había forma de llegar a él.
  return (
    <div
      className="relative flex min-h-full items-start justify-center overflow-y-auto px-6 py-8 sm:items-center"
    >
      <div className="panel-in relative w-full max-w-[25rem]">
        {/* Firma de Nubimio sobre la noche, fuera de la tarjeta: es lo primero que se lee. */}
        <div className="mb-7 flex justify-center text-txt">
          <MarcaSkyway grande />
        </div>
        <div
          key={errorShake}
          className={cx(
            'rounded-2xl border border-line bg-surface px-7 py-8 max-sm:px-5',
            errorShake > 0 && 'shake',
          )}
        >
          <div className="mb-6 text-center">
            <h1 className="text-xl font-bold">Configuración inicial</h1>
            <p className="mt-1 text-sm text-sub">Crea la cuenta de administrador de Skyway para comenzar</p>
            <p className="mt-1 text-sm text-sub">
              Será tu cuenta <span translate="no">Nubimio</span>, la misma para Skyway y para el correo.
            </p>
          </div>
          <form onSubmit={submit} className="flex flex-col gap-4">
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
                autoFocus
              />
            </Field>
            <Field label="Contraseña" hint="Mínimo 8 caracteres">
              <div className="relative">
                <input
                  className="input pr-10"
                  type={showPw ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={8}
                />
                <button
                  type="button"
                  onClick={() => setShowPw(!showPw)}
                  className="press absolute right-0 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg leading-none text-subtle transition-colors hover:text-txt"
                  title={showPw ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                  aria-label={showPw ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                >
                  {showPw ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </Field>
            {error && <p className="tab-in text-sm text-err">{error}</p>}
            <Button type="submit" size="lg" loading={loading} className="w-full">
              Crear cuenta
            </Button>
          </form>
        </div>
        <p className="mt-4 flex items-center justify-center gap-1.5 text-xs text-subtle">
          <ShieldCheck size={12} /> Intentos limitados por IP · toda la actividad queda en el registro de actividad
        </p>
      </div>
    </div>
  );
}
