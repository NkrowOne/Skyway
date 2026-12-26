import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, CheckCircle2, Eye, EyeOff } from 'lucide-react';
import { api, ApiError } from '../api';
import { CodigoAcceso, CodigoEnviado } from '../components/CodigoAcceso';
import { Marca } from '../components/Marca';
import { Button, Field, Skeleton } from '../components/ui';

/*
 * Crear o cambiar la contraseña desde el enlace del correo (`/crear-contrasena?t=…`).
 *
 * El token se lee una vez y se quita de la dirección: no debe quedar en el
 * historial ni viajar en el Referer. Es de un solo uso, así que se guarda en
 * una referencia y no se vuelve a leer de la URL. La política de longitud es la
 * del servidor (8 a 200 caracteres). Con el móvil verificado, después de la contraseña se pide un
 * código por SMS, y al acertarlo se inicia sesión. Sin él, canjear el enlace no la inicia.
 *
 * La marca va igual que en `Acceso.tsx`: si cambia allí, hay que cambiarla aquí.
 */
const MIN = 8;
const MAX = 200;

interface DatosEnlace {
  valid: boolean;
  email: string;
  purpose: 'invite' | 'reset';
}

function Marco({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-full flex-col items-center justify-start overflow-y-auto px-4 py-8 sm:justify-center sm:py-10">
      <div className="mb-7 flex justify-center text-txt">
        <Marca alto={28} />
      </div>
      <div className="w-full max-w-sm rounded-2xl border border-line bg-surface p-6">{children}</div>
    </div>
  );
}

export default function CrearContrasenaPage() {
  const token = useRef<string | null>(null);
  if (token.current === null) {
    token.current = new URLSearchParams(window.location.search).get('t') ?? '';
    window.history.replaceState(null, '', '/crear-contrasena');
  }
  const t = token.current;

  const [password, setPassword] = useState('');
  const [repetida, setRepetida] = useState('');
  const [ver, setVer] = useState(false);
  const [error, setError] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [hecho, setHecho] = useState(false);
  const [codigo, setCodigo] = useState<CodigoEnviado | null>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const campo = useRef<HTMLInputElement>(null);

  const enlace = useQuery({
    queryKey: ['password-link', t],
    queryFn: () => api.get<DatosEnlace>(`/auth/password-link/${encodeURIComponent(t)}`),
    enabled: !!t,
    retry: false,
    staleTime: Infinity,
  });

  useEffect(() => {
    if (enlace.data) campo.current?.focus();
  }, [enlace.data]);

  const invitacion = enlace.data?.purpose === 'invite';
  const accion = invitacion ? 'Crear contraseña' : 'Guardar contraseña';

  const errLongitud = password && (password.length < MIN || password.length > MAX) ? `Entre ${MIN} y ${MAX} caracteres.` : null;
  const errRepetida = repetida && repetida !== password ? 'Las contraseñas no coinciden.' : null;
  const valido = password.length >= MIN && password.length <= MAX && repetida === password;

  const guardar = (cifras?: string) => api.post<{ codigo?: CodigoEnviado }>(`/auth/password-link/${encodeURIComponent(t)}`, { password, codigo: cifras });

  const enviar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valido) return;
    setError('');
    setEnviando(true);
    try {
      const r = await guardar();
      if (r.codigo) setCodigo(r.codigo);
      else setHecho(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        // El enlace se ha usado o caducado mientras escribías.
        enlace.refetch();
      } else {
        setError(err instanceof Error ? err.message : 'No se ha podido guardar la contraseña.');
      }
    } finally {
      setEnviando(false);
    }
  };

  const noValido = !t || (enlace.isError && enlace.error instanceof ApiError && enlace.error.status === 404);

  if (noValido) {
    return (
      <Marco>
        <div role="alert" className="flex flex-col items-center gap-2 text-center">
          <AlertCircle size={22} className="text-err" aria-hidden />
          <h1 className="text-base font-semibold">Este enlace ya no es válido</h1>
          <p className="text-sm leading-5 text-sub">Ha caducado o ya se ha utilizado: cada enlace solo es válido una vez y durante un tiempo limitado.</p>
          <p className="text-xs leading-5 text-subtle">Solicita uno nuevo a quien te concedió acceso o, si ya tienes contraseña, accede con ella.</p>
          <Link to="/login" className="mt-3 inline-flex h-9 items-center rounded-lg border border-line bg-surface2 px-4 text-sm font-medium hover:bg-surface3">
            Acceder
          </Link>
        </div>
      </Marco>
    );
  }

  if (enlace.isError) {
    return (
      <Marco>
        <div role="alert" className="flex flex-col items-center gap-2 text-center">
          <AlertCircle size={22} className="text-err" aria-hidden />
          <h1 className="text-base font-semibold">No se ha podido comprobar el enlace</h1>
          <p className="text-sm leading-5 text-sub">{enlace.error instanceof Error ? enlace.error.message : 'Vuelve a intentarlo.'}</p>
          <Button className="mt-3" variant="secondary" onClick={() => enlace.refetch()} loading={enlace.isFetching}>
            Reintentar
          </Button>
        </div>
      </Marco>
    );
  }

  if (hecho) {
    return (
      <Marco>
        <div role="status" className="flex flex-col items-center gap-2 text-center">
          <CheckCircle2 size={22} className="text-ok" aria-hidden />
          <h1 className="text-base font-semibold">{invitacion ? 'Contraseña creada' : 'Contraseña guardada'}</h1>
          <p className="text-sm leading-5 text-sub">Ya puedes acceder con {enlace.data?.email} y tu contraseña nueva.</p>
          <Link to="/login" className="mt-3 inline-flex h-9 items-center rounded-lg border border-line bg-surface2 px-4 text-sm font-medium hover:bg-surface3">
            Acceder
          </Link>
        </div>
      </Marco>
    );
  }

  if (!enlace.data) {
    return (
      <Marco>
        <div className="flex flex-col gap-3" aria-busy>
          <Skeleton className="h-6 w-2/3" />
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      </Marco>
    );
  }

  if (codigo) {
    return (
      <Marco>
        <h1 className="mb-4 text-center text-lg font-semibold">Confirma que eres tú</h1>
        <CodigoAcceso
          boton="Guardar contraseña y acceder"
          inicial={codigo}
          comprobar={(cifras) => guardar(cifras)}
          reenviar={async () => {
            const r = await guardar();
            // Sin código es que ya no hace falta (se acaba de retirar el móvil): ha quedado guardada.
            if (!r.codigo) setHecho(true);
            return r.codigo ?? codigo;
          }}
          alEntrar={() => {
            queryClient.clear();
            navigate('/');
          }}
          alVolver={(motivo) => {
            setCodigo(null);
            if (motivo) void enlace.refetch();
          }}
        />
      </Marco>
    );
  }

  return (
    <Marco>
      <h1 className="text-center text-lg font-semibold">{invitacion ? 'Crea tu contraseña' : 'Cambia tu contraseña'}</h1>
      <p className="mb-4 mt-1 break-all text-center text-sm text-sub">{enlace.data.email}</p>
      <form onSubmit={enviar} className="flex flex-col gap-4">
        <Field label="Contraseña nueva" error={errLongitud} hint={`Mínimo ${MIN} caracteres.`}>
          <div className="relative">
            <input
              ref={campo}
              className="input pr-10"
              type={ver ? 'text' : 'password'}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={!!errLongitud}
              required
            />
            <button
              type="button"
              onClick={() => setVer(!ver)}
              className="press absolute right-0 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg leading-none text-subtle hover:text-txt"
              title={ver ? 'Ocultar contraseña' : 'Mostrar contraseña'}
              aria-label={ver ? 'Ocultar contraseña' : 'Mostrar contraseña'}
            >
              {ver ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
        </Field>
        <Field label="Repite la contraseña" error={errRepetida}>
          <input
            className="input"
            type={ver ? 'text' : 'password'}
            autoComplete="new-password"
            value={repetida}
            onChange={(e) => setRepetida(e.target.value)}
            aria-invalid={!!errRepetida}
            required
          />
        </Field>
        {error && (
          <p role="alert" className="text-sm text-err">
            {error}
          </p>
        )}
        <Button type="submit" size="lg" loading={enviando} disabled={!valido}>
          {accion}
        </Button>
      </form>
    </Marco>
  );
}
