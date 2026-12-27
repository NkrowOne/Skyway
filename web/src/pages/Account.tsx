import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Fingerprint, KeyRound, Plus, SunMoon, Trash2 } from 'lucide-react';
import { api } from '../api';
import { CodigosRecuperacion } from '../components/CodigosRecuperacion';
import { SeccionPerfil as Section } from '../components/SeccionPerfil';
import { Button, ConfirmModal, CopyButton, ErrorState, Field, Modal, Segmented, useToast } from '../components/ui';
import { ApiToken, Me, Passkey } from '../types';
import { fmtDate, timeAgo } from '../utils';
import { passkeysSupported, registerPasskey } from '../webauthn';
import { EnLinea } from '../components/listas';
import { useAspecto, type Aspecto } from '../tema';

const ASPECTOS: { key: Aspecto; label: string }[] = [
  { key: 'dispositivo', label: 'Automático' },
  { key: 'claro', label: 'Claro' },
  { key: 'noche', label: 'Oscuro' },
];

export default function AccountPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [aspecto, setAspecto] = useAspecto();

  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });

  // ---- contraseña ----
  const [currentPw, setCurrentPw] = useState('');
  const [nextPw, setNextPw] = useState('');
  // Desmarcado por defecto: revocar los tokens rompería las automatizaciones.
  const [revocarAccesos, setRevocarAccesos] = useState(false);
  const changePw = useMutation({
    mutationFn: () => api.post('/auth/password', { current: currentPw, next: nextPw, revocarAccesos }),
    onSuccess: () => {
      setCurrentPw('');
      setNextPw('');
      setRevocarAccesos(false);
      toast('Contraseña actualizada', 'ok');
      queryClient.invalidateQueries({ queryKey: ['passkeys'] });
      queryClient.invalidateQueries({ queryKey: ['tokens'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // ---- passkeys ----
  const passkeys = useQuery({ queryKey: ['passkeys'], queryFn: () => api.get<{ passkeys: Passkey[] }>('/auth/passkeys') });
  const [pkModal, setPkModal] = useState(false);
  const [pkName, setPkName] = useState('');
  const [pkBusy, setPkBusy] = useState(false);
  const [pkDelete, setPkDelete] = useState<Passkey | null>(null);

  const addPasskey = async () => {
    setPkBusy(true);
    try {
      await registerPasskey(pkName.trim() || 'Mi llave de acceso');
      setPkModal(false);
      setPkName('');
      toast('Llave de acceso registrada', 'ok');
      queryClient.invalidateQueries({ queryKey: ['passkeys'] });
    } catch (err) {
      if ((err as DOMException)?.name !== 'NotAllowedError') toast((err as Error).message, 'err');
    } finally {
      setPkBusy(false);
    }
  };

  const removePasskey = useMutation({
    mutationFn: (id: string) => api.del(`/auth/passkeys/${id}`),
    onSuccess: () => {
      setPkDelete(null);
      toast('Llave de acceso eliminada', 'ok');
      queryClient.invalidateQueries({ queryKey: ['passkeys'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // ---- tokens de API ----
  const tokens = useQuery({ queryKey: ['tokens'], queryFn: () => api.get<{ tokens: ApiToken[] }>('/tokens') });
  const [tokModal, setTokModal] = useState(false);
  const [tokName, setTokName] = useState('');
  const [tokDays, setTokDays] = useState('');
  const [newToken, setNewToken] = useState<string | null>(null);
  const [tokDelete, setTokDelete] = useState<ApiToken | null>(null);

  const createToken = useMutation({
    mutationFn: () =>
      api.post<{ token: string }>('/tokens', {
        name: tokName.trim(),
        expiresDays: tokDays ? Number(tokDays) : null,
      }),
    onSuccess: (res) => {
      setNewToken(res.token);
      setTokModal(true); // fuerza el modal abierto: el secreto solo se muestra una vez
      setTokName('');
      setTokDays('');
      queryClient.invalidateQueries({ queryKey: ['tokens'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const removeToken = useMutation({
    mutationFn: (id: string) => api.del(`/tokens/${id}`),
    onSuccess: () => {
      setTokDelete(null);
      toast('Token revocado', 'ok');
      queryClient.invalidateQueries({ queryKey: ['tokens'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <div className="mx-auto flex max-w-[48.75rem] flex-col gap-5 px-4 py-7 sm:px-8 sm:py-8">
      <div className="mb-2">
        <h1 className="text-2xl font-semibold">Mi perfil</h1>
        <p className="mt-1.5 text-sm text-sub">
          {me.data?.user?.email} · {me.data?.user?.role === 'admin' ? 'administrador' : 'miembro'}
        </p>
      </div>

      <Section
        icon={<Fingerprint size={15} />}
        iconClass="text-acc-soft"
        title="Llaves de acceso"
        description="Inicia sesión con la huella, el rostro o el PIN del dispositivo."
        aside={
          passkeysSupported() ? (
            <Button size="sm" onClick={() => setPkModal(true)}>
              <Plus size={13} /> Añadir llave de acceso
            </Button>
          ) : (
            <span className="text-xs text-subtle">El navegador no admite llaves de acceso</span>
          )
        }
      >
        {/* Un fallo de carga no es «sin passkeys»: antes se pintaba el hueco
            vacío y parecía que se habían borrado. */}
        {passkeys.isError ? (
          <ErrorState
            compact
            className="rounded-lg border border-dashed border-line"
            title="No se han podido cargar las llaves de acceso"
            error={passkeys.error}
            onRetry={() => passkeys.refetch()}
            retrying={passkeys.isFetching}
          />
        ) : (passkeys.data?.passkeys ?? []).length === 0 ? (
          <p className="rounded-lg border border-dashed border-line bg-bg px-4 py-5 text-center text-xs text-subtle">
            {passkeys.isLoading ? 'Cargando…' : 'Todavía no hay llaves de acceso. Añade una para acceder sin contraseña.'}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {passkeys.data!.passkeys.map((p) => (
              <div key={p.id} className="flex items-center justify-between gap-3 rounded-lg border border-line bg-bg px-3.5 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{p.name}</p>
                  <p className="mt-px text-xs text-subtle">
                    <EnLinea
                      datos={[
                        <>
                          dominio <span className="font-mono">{p.rp_id}</span>
                        </>,
                        `creada ${timeAgo(p.created_at)}`,
                        p.last_used_at ? `último uso: ${timeAgo(p.last_used_at)}` : 'sin uso',
                      ]}
                    />
                  </p>
                </div>
                <button
                  onClick={() => setPkDelete(p)}
                  className="rounded-md p-1.5 text-subtle transition-colors hover:bg-err/[.12] hover:text-err max-sm:p-2.5"
                  title="Eliminar llave de acceso"
                  aria-label={`Eliminar la llave de acceso ${p.name}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        <p className="mt-3 text-xs text-subtle">
          Cada llave de acceso solo sirve en el dominio donde se creó. Si cambias de dominio, registra una nueva desde él.
        </p>
      </Section>

      <CodigosRecuperacion />

      <Section icon={<SunMoon size={15} />} iconClass="text-sub" title="Aspecto" description="En automático, el del dispositivo. Se recuerda en este navegador.">
        <Segmented options={ASPECTOS} value={aspecto} onChange={setAspecto} label="Aspecto del panel" />
      </Section>

      <Section
        icon={<Bot size={15} />}
        iconClass="text-info"
        title="Tokens de API"
        description="Para automatizaciones, agentes e integraciones de CI/CD. Heredan los permisos de tu usuario."
        aside={
          <Button size="sm" onClick={() => { setNewToken(null); setTokModal(true); }}>
            <Plus size={13} /> Crear token
          </Button>
        }
      >
        {tokens.isError ? (
          <ErrorState
            compact
            className="rounded-lg border border-dashed border-line"
            title="No se han podido cargar los tokens"
            error={tokens.error}
            onRetry={() => tokens.refetch()}
            retrying={tokens.isFetching}
          />
        ) : (tokens.data?.tokens ?? []).length === 0 ? (
          <p className="rounded-lg border border-dashed border-line bg-bg px-4 py-5 text-center text-xs text-subtle">
            {tokens.isLoading ? 'Cargando…' : 'No hay tokens. Crea uno para controlar Skyway desde fuera del panel.'}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {tokens.data!.tokens.map((t) => (
              <div key={t.id} className="flex items-center justify-between gap-3 rounded-lg border border-line bg-bg px-3.5 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{t.name}</p>
                  <p className="mt-px text-xs text-subtle">
                    <EnLinea
                      datos={[
                        <span className="font-mono">{t.prefix}…</span>,
                        `creado ${timeAgo(t.created_at)}`,
                        t.last_used_at ? `último uso: ${timeAgo(t.last_used_at)}` : 'sin uso',
                        t.expires_at && `caduca el ${fmtDate(t.expires_at)}`,
                      ]}
                    />
                  </p>
                </div>
                <button
                  onClick={() => setTokDelete(t)}
                  className="rounded-md p-1.5 text-subtle transition-colors hover:bg-err/[.12] hover:text-err max-sm:p-2.5"
                  title="Revocar token"
                  aria-label={`Revocar el token ${t.name}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        <p className="mt-3 text-xs text-subtle">
          Uso: <span className="font-mono">Authorization: Bearer sky_…</span> en las peticiones a la API REST. El token completo solo se
          muestra al crearlo.
        </p>
      </Section>

      <Section
        icon={<KeyRound size={15} />}
        iconClass="text-warn"
        title="Contraseña"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Contraseña actual">
            <input className="input" type="password" value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} />
          </Field>
          <Field label="Nueva contraseña" hint="Mínimo 8 caracteres">
            <input className="input" type="password" value={nextPw} onChange={(e) => setNextPw(e.target.value)} />
          </Field>
        </div>
        <label className="mt-3 flex items-center gap-2 text-xs text-subtle">
          <input type="checkbox" className="h-4 w-4 shrink-0 accent-acc" checked={revocarAccesos} onChange={(e) => setRevocarAccesos(e.target.checked)} />
          Revocar también mis tokens de API, llaves de acceso y códigos de recuperación
        </label>
        <div className="mt-3.5 flex justify-end">
          <Button size="sm" onClick={() => changePw.mutate()} loading={changePw.isPending} disabled={!currentPw || nextPw.length < 8}>
            Cambiar contraseña
          </Button>
        </div>
      </Section>

      {/* ---- modales ---- */}
      <Modal
        open={pkModal}
        onClose={() => {
          if (pkBusy) return; // el navegador está pidiendo la huella/PIN: cerrar ahora solo confunde
          setPkModal(false);
        }}
        title="Añadir llave de acceso"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!pkBusy) void addPasskey();
          }}
        >
          <Field label="Nombre" hint="Nombre identificativo: «Portátil», «iPhone», «YubiKey»">
            <input
              className="input"
              value={pkName}
              onChange={(e) => setPkName(e.target.value)}
              placeholder="Ej.: Mi llave de acceso"
              maxLength={60}
              autoFocus
            />
          </Field>
          <p className="mt-3 text-xs text-subtle">El navegador solicitará la huella, el rostro o el PIN del dispositivo.</p>
          <div className="mt-5 flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setPkModal(false)} disabled={pkBusy}>
              Cancelar
            </Button>
            <Button type="submit" loading={pkBusy}>
              <Fingerprint size={14} /> Continuar
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={tokModal}
        onClose={() => {
          if (createToken.isPending) return; // no cerrar mientras se genera: perdería el secreto
          setTokModal(false);
        }}
        title={newToken ? 'Token creado' : 'Crear token de API'}
      >
        {newToken ? (
          <>
            <p className="text-sm text-sub">
              Copia el token ahora: <strong>no volverá a mostrarse.</strong>
            </p>
            <div className="mt-3 flex items-center gap-2 rounded-lg border border-line bg-bg px-3 py-2.5">
              <code className="min-w-0 flex-1 break-all font-mono text-xs">{newToken}</code>
              <CopyButton value={newToken} />
            </div>
            <div className="mt-5 flex justify-end">
              <Button onClick={() => { setTokModal(false); setNewToken(null); }}>Aceptar</Button>
            </div>
          </>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (tokName.trim() && !createToken.isPending) createToken.mutate();
            }}
          >
            <div className="flex flex-col gap-3">
              <Field label="Nombre" hint="Persona o herramienta que lo utiliza: «Agente», «CI de GitHub»">
                <input className="input" value={tokName} onChange={(e) => setTokName(e.target.value)} maxLength={60} autoFocus />
              </Field>
              <Field label="Caducidad en días" hint="Si se deja vacío, el token no caduca">
                <input
                  className="input tnum"
                  type="number"
                  min={1}
                  max={3650}
                  placeholder="90"
                  value={tokDays}
                  onChange={(e) => setTokDays(e.target.value)}
                />
              </Field>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setTokModal(false)}>
                Cancelar
              </Button>
              <Button type="submit" loading={createToken.isPending} disabled={!tokName.trim()}>
                Crear token
              </Button>
            </div>
          </form>
        )}
      </Modal>

      <ConfirmModal
        open={!!pkDelete}
        onClose={() => setPkDelete(null)}
        onConfirm={() => pkDelete && removePasskey.mutate(pkDelete.id)}
        title="Eliminar llave de acceso"
        message={`«${pkDelete?.name}» dejará de ser válida para iniciar sesión. Asegúrate de conservar otra forma de acceso.`}
        loading={removePasskey.isPending}
      />

      <ConfirmModal
        open={!!tokDelete}
        onClose={() => setTokDelete(null)}
        onConfirm={() => tokDelete && removeToken.mutate(tokDelete.id)}
        title="Revocar token"
        message={`Las integraciones que usen «${tokDelete?.name}» dejarán de funcionar de inmediato.`}
        confirmLabel="Revocar"
        loading={removeToken.isPending}
      />
    </div>
  );
}
