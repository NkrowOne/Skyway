import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { api } from '../api';
import { DisponibilidadDominio, RegistradorAjustesView } from '../types';
import { cx } from '../utils';
import { useSinGuardar } from './ajustes/PaginaPestanas';
import { Pasos } from './ajustes/Seccion';
import { Button, ConfirmModal, ErrorState, Field, Skeleton, StatusBadge, useFlash, useToast } from './ui';

/**
 * Ajustes → Compra de dominios: compra automática de dominios tras el cobro (Cloudflare
 * para los .com y la zona DNS, Dondominio para los .es) y el buzón del que se
 * leen las respuestas de los clientes. Cada bloque se guarda con su propio
 * botón: los secretos solo se escriben y nunca vuelven del servidor.
 */
export default function DominiosSettings() {
  const ajustes = useQuery({
    queryKey: ['registradorAjustes'],
    queryFn: () => api.get<RegistradorAjustesView>('/registrador/ajustes'),
  });

  if (ajustes.isLoading) return <Skeleton className="h-40 w-full rounded-lg" />;
  if (ajustes.isError || !ajustes.data) {
    return (
      <ErrorState
        compact
        className="rounded-lg border border-dashed border-line"
        title="No se han podido cargar los ajustes de dominios"
        error={ajustes.error}
        onRetry={() => ajustes.refetch()}
        retrying={ajustes.isFetching}
      />
    );
  }

  const a = ajustes.data;
  return (
    <div className="flex flex-col gap-5">
      <Limites ajustes={a} />
      <Bloque titulo="Cloudflare (compra de dominios)">
        <Cloudflare ajustes={a} />
      </Bloque>
      <Bloque titulo="Dondominio (dominios .es)">
        <Dondominio ajustes={a} />
      </Bloque>
      <Bloque titulo="Buzón de las altas">
        <Respuestas ajustes={a} />
      </Bloque>
    </div>
  );
}

function Bloque({ titulo, children }: { titulo: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t border-line pt-4">
      <h3 className="text-sm font-medium text-txt">{titulo}</h3>
      {children}
    </section>
  );
}

function useGuardar(mensaje: string, alGuardar?: () => void) {
  const toast = useToast();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (cuerpo: unknown) => api.patch<{ ok: boolean; ajustes: RegistradorAjustesView }>('/registrador/ajustes', cuerpo),
    onSuccess: (res) => {
      queryClient.setQueryData(['registradorAjustes'], res.ajustes);
      alGuardar?.();
      toast(mensaje, 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
}

function eurosACents(texto: string): number | null {
  const n = Number(texto.replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

function centsAEuros(cents: number): string {
  return (cents / 100).toLocaleString('es-ES', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function Configurado({ si }: { si: boolean }) {
  return si ? (
    <StatusBadge size="sm" tone="ok" label="Configurado" />
  ) : (
    <StatusBadge tone="neutral" size="sm" label="Sin configurar" />
  );
}

function Limites({ ajustes }: { ajustes: RegistradorAjustesView }) {
  const [tope, setTope] = useState(centsAEuros(ajustes.topeCents));
  const [cambio, setCambio] = useState(centsAEuros(ajustes.usdEurCents));
  const [hecho, flash] = useFlash();
  const guardar = useGuardar('Límites guardados.', flash);
  const topeCents = eurosACents(tope);
  const cambioCents = eurosACents(cambio);
  const sinCambios = topeCents === ajustes.topeCents && cambioCents === ajustes.usdEurCents;
  useSinGuardar(!sinCambios);

  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label="Tope por dominio (€, sin IVA)"
          hint="Precio máximo de un dominio incluido. Un dominio más caro se ofrece al cliente con el sobrecoste."
          error={tope && !topeCents ? 'Escribe un importe mayor que cero.' : null}
        >
          <input className="input tabular-nums" inputMode="decimal" value={tope} onChange={(e) => setTope(e.target.value)} />
        </Field>
        <Field
          label="Cambio de 1 USD en euros"
          hint="Cloudflare cobra en dólares. Se usa para comparar con el tope."
          error={cambio && !cambioCents ? 'Escribe un importe mayor que cero.' : null}
        >
          <input className="input tabular-nums" inputMode="decimal" value={cambio} onChange={(e) => setCambio(e.target.value)} />
        </Field>
      </div>
      <div>
        <Button
          size="sm"
          onClick={() => guardar.mutate({ topeCents, usdEurCents: cambioCents })}
          loading={guardar.isPending}
          disabled={!topeCents || !cambioCents || sinCambios}
          success={hecho}
        >
          Guardar límites
        </Button>
      </div>
    </div>
  );
}

function Cloudflare({ ajustes }: { ajustes: RegistradorAjustesView }) {
  const cf = ajustes.cloudflare;
  const guardado = cf.accountId ?? '';
  const [accountId, setAccountId] = useState(guardado);
  useEffect(() => setAccountId(guardado), [guardado]);
  const [token, setToken] = useState('');
  const [quitar, setQuitar] = useState(false);
  const [hecho, flash] = useFlash();
  const guardar = useGuardar('Cloudflare guardado.', () => {
    setToken('');
    setQuitar(false);
    flash();
  });
  const faltaToken = !cf.configurado && !token.trim();
  const sinCambios = !token.trim() && accountId.trim() === guardado;
  useSinGuardar(!sinCambios);

  return (
    <div className="flex flex-col gap-3">
      <ConfirmModal
        open={quitar}
        onClose={() => setQuitar(false)}
        onConfirm={() => guardar.mutate({ cloudflare: null })}
        loading={guardar.isPending}
        title="Desconectar Cloudflare"
        message="Dejarán de comprarse dominios .com y de crearse las zonas de los .es. Los dominios ya comprados no cambian."
        confirmLabel="Desconectar"
      />
      <Pasos puesta={cf.configurado} clave="el token">
        <li>
          En Cloudflare, crea un token propio (no el del DNS automático) con los permisos{' '}
          <span className="font-medium text-txt">Account · Registrar Domains · Admin</span>,{' '}
          <span className="font-medium text-txt">Zone · Zone · Edit</span> y{' '}
          <span className="font-medium text-txt">Zone · DNS · Edit</span>, limitado a tu cuenta.
        </li>
        <li>Copia el Account ID de la página de inicio de tu cuenta.</li>
        <li>Pégalos aquí y guarda. Las compras se cargan al método de pago de esa cuenta.</li>
      </Pasos>
      <Field label="Account ID">
        <input
          className="input font-mono text-xs"
          autoComplete="off"
          spellCheck={false}
          placeholder="32 caracteres hexadecimales"
          value={accountId}
          onChange={(e) => setAccountId(e.target.value)}
        />
      </Field>
      <Field
        label={
          <span className="flex flex-wrap items-center gap-1.5">
            Token de API <Configurado si={cf.configurado} />
          </span>
        }
        hint="Solo se guarda en el servidor y no se vuelve a mostrar."
      >
        <input
          className="input font-mono text-xs"
          type="password"
          autoComplete="off"
          placeholder={cf.configurado ? '•••• (escribe para reemplazar)' : 'Token de API'}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          onClick={() => guardar.mutate({ cloudflare: { accountId: accountId.trim(), ...(token.trim() ? { token: token.trim() } : {}) } })}
          loading={guardar.isPending && !quitar}
          disabled={!accountId.trim() || faltaToken || sinCambios}
          success={hecho}
        >
          Guardar
        </Button>
        {cf.configurado && (
          <Button variant="ghost" size="sm" onClick={() => setQuitar(true)} className="text-err hover:bg-err/[.1]">
            <Trash2 size={13} /> Desconectar
          </Button>
        )}
      </div>
    </div>
  );
}

function Dondominio({ ajustes }: { ajustes: RegistradorAjustesView }) {
  const dd = ajustes.dondominio;
  const guardado = dd.usuario ?? '';
  const [usuario, setUsuario] = useState(guardado);
  useEffect(() => setUsuario(guardado), [guardado]);
  const [clave, setClave] = useState('');
  const [quitar, setQuitar] = useState(false);
  const [hecho, flash] = useFlash();
  const guardar = useGuardar('Dondominio guardado.', () => {
    setClave('');
    setQuitar(false);
    flash();
  });
  const faltaClave = !dd.configurado && !clave.trim();
  const sinCambios = !clave.trim() && usuario.trim() === guardado;
  useSinGuardar(!sinCambios);

  return (
    <div className="flex flex-col gap-3">
      <ConfirmModal
        open={quitar}
        onClose={() => setQuitar(false)}
        onConfirm={() => guardar.mutate({ dondominio: null })}
        loading={guardar.isPending}
        title="Desconectar Dondominio"
        message="Dejarán de comprarse dominios .es. Los dominios ya comprados no cambian."
        confirmLabel="Desconectar"
      />
      <Pasos puesta={dd.configurado} clave="la clave">
        <li>En el panel de la API de Dondominio, crea la clave y autoriza la IP de este servidor. Dondominio rechaza las peticiones de cualquier otra IP.</li>
        <li>Pega aquí el usuario y la clave, y guarda los cambios.</li>
        <li>Añade saldo a la cuenta. Los dominios .es se pagan con ese saldo.</li>
        <li>Conecta también Cloudflare. La zona DNS de cada dominio .es se crea allí antes de la compra.</li>
      </Pasos>
      {dd.configurado && dd.saldo && (
        <p className="text-xs leading-5 text-sub">
          Saldo: {(dd.saldo.cents / 100).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })} ({new Date(dd.saldo.leidoAt).toLocaleString('es-ES')}).
        </p>
      )}
      {dd.configurado && dd.saldoError && <p className="text-xs leading-5 text-err">Última consulta del saldo sin éxito. {dd.saldoError}</p>}
      <Field label="Usuario de la API">
        <input className="input font-mono text-xs" autoComplete="off" spellCheck={false} value={usuario} onChange={(e) => setUsuario(e.target.value)} />
      </Field>
      <Field
        label={
          <span className="flex flex-wrap items-center gap-1.5">
            Clave de la API <Configurado si={dd.configurado} />
          </span>
        }
        hint="Solo se guarda en el servidor y no se vuelve a mostrar."
      >
        <input
          className="input font-mono text-xs"
          type="password"
          autoComplete="off"
          placeholder={dd.configurado ? '•••• (escribe para reemplazar)' : 'Clave de la API'}
          value={clave}
          onChange={(e) => setClave(e.target.value)}
        />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          onClick={() => guardar.mutate({ dondominio: { usuario: usuario.trim(), ...(clave.trim() ? { clave: clave.trim() } : {}) } })}
          loading={guardar.isPending && !quitar}
          disabled={!usuario.trim() || faltaClave || sinCambios}
          success={hecho}
        >
          Guardar
        </Button>
        {dd.configurado && (
          <Button variant="ghost" size="sm" onClick={() => setQuitar(true)} className="text-err hover:bg-err/[.1]">
            <Trash2 size={13} /> Desconectar
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * Buzón de las altas en un paso: Skyway busca el buzón en Mailway, crea la
 * contraseña de aplicación y la guarda sin enseñarla. Solo con la sesión.
 */
function ConectarRespuestas({ actual, children }: { actual: string | null; children?: React.ReactNode }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [buzon, setBuzon] = useState(actual ?? '');
  useEffect(() => setBuzon(actual ?? ''), [actual]);
  const conectar = useMutation({
    mutationFn: () => api.post<{ ok: boolean; ajustes: RegistradorAjustesView }>('/registrador/respuestas/conectar', { buzon: buzon.trim() }),
    onSuccess: (res) => {
      queryClient.setQueryData(['registradorAjustes'], res.ajustes);
      toast('Buzón conectado.', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  useSinGuardar(buzon.trim().toLowerCase() !== (actual ?? ''));
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="w-full sm:w-72">
        <Field
          label={
            <span className="flex flex-wrap items-center gap-1.5">
              Buzón en Mailway <Configurado si={actual !== null} />
            </span>
          }
        >
          <input className="input" type="email" autoComplete="off" value={buzon} onChange={(e) => setBuzon(e.target.value)} />
        </Field>
      </div>
      <Button onClick={() => conectar.mutate()} loading={conectar.isPending} disabled={!buzon.trim() || buzon.trim() === actual}>
        {actual ? 'Cambiar' : 'Conectar'}
      </Button>
      {children}
    </div>
  );
}

function Respuestas({ ajustes }: { ajustes: RegistradorAjustesView }) {
  const r = ajustes.respuestas;
  const [sessionUrl, setSessionUrl] = useState(r.sessionUrl ?? '');
  const [usuario, setUsuario] = useState(r.usuario ?? '');
  const [buzon, setBuzon] = useState(r.buzon ?? '');
  // Conectar el buzón de Mailway, o desconectarlo, cambia también estos datos.
  useEffect(() => {
    setSessionUrl(r.sessionUrl ?? '');
    setUsuario(r.usuario ?? '');
    setBuzon(r.buzon ?? '');
  }, [r.sessionUrl, r.usuario, r.buzon]);
  const [clave, setClave] = useState('');
  const [quitar, setQuitar] = useState(false);
  const [hecho, flash] = useFlash();
  const guardar = useGuardar('Buzón guardado.', () => {
    setClave('');
    setQuitar(false);
    flash();
  });
  const faltaClave = !r.configurado && !clave.trim();
  const completo = sessionUrl.trim() && usuario.trim() && buzon.trim() && !faltaClave;
  const sinCambios = !clave.trim() && sessionUrl.trim() === (r.sessionUrl ?? '') && usuario.trim() === (r.usuario ?? '') && buzon.trim() === (r.buzon ?? '');
  useSinGuardar(!sinCambios);

  return (
    <div className="flex flex-col gap-3">
      <ConfirmModal
        open={quitar}
        onClose={() => setQuitar(false)}
        onConfirm={() => guardar.mutate({ respuestas: null })}
        loading={guardar.isPending}
        title="Desconectar el buzón de las altas"
        message="Las respuestas de los clientes por correo dejarán de leerse. Podrán elegir su dominio desde el enlace."
        confirmLabel="Desconectar"
      />
      <p className="text-xs leading-5 text-sub">Recibe el dominio que elige cada cliente al responder al correo del alta.</p>
      <ConectarRespuestas actual={r.configurado ? r.buzon : null}>
        {r.configurado && (
          <Button variant="ghost" onClick={() => setQuitar(true)} className="text-err hover:bg-err/[.1]">
            <Trash2 size={14} /> Desconectar
          </Button>
        )}
      </ConectarRespuestas>
      <details className="group text-sm">
        <summary className="w-fit cursor-pointer text-xs font-medium text-acc-soft hover:underline">Usar otro servidor de correo</summary>
        <div className="mt-3 flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="URL de sesión JMAP" hint="Por ejemplo, https://mail.tudominio.es/.well-known/jmap">
              <input className="input font-mono text-xs" autoComplete="off" spellCheck={false} value={sessionUrl} onChange={(e) => setSessionUrl(e.target.value)} />
            </Field>
            <Field label="Dirección del buzón">
              <input className="input" type="email" autoComplete="off" value={buzon} onChange={(e) => setBuzon(e.target.value)} />
            </Field>
            <Field label="Usuario">
              <input className="input font-mono text-xs" autoComplete="off" spellCheck={false} value={usuario} onChange={(e) => setUsuario(e.target.value)} />
            </Field>
            <Field
              label={
                <span className="flex flex-wrap items-center gap-1.5">
                  Contraseña de aplicación <Configurado si={r.configurado} />
                </span>
              }
            >
              <input
                className="input font-mono text-xs"
                type="password"
                autoComplete="off"
                placeholder={r.configurado ? '•••• (escribe para reemplazar)' : 'Contraseña de aplicación'}
                value={clave}
                onChange={(e) => setClave(e.target.value)}
              />
            </Field>
          </div>
          <div>
            <Button
              size="sm"
              onClick={() =>
                guardar.mutate({
                  respuestas: { sessionUrl: sessionUrl.trim(), usuario: usuario.trim(), buzon: buzon.trim(), ...(clave.trim() ? { clave: clave.trim() } : {}) },
                })
              }
              loading={guardar.isPending && !quitar}
              disabled={!completo || sinCambios}
              success={hecho}
            >
              Guardar
            </Button>
          </div>
        </div>
      </details>
    </div>
  );
}

const fmtEur = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });

/** Consulta suelta: no necesita la compra de dominios configurada para escribir el nombre. */
export function ComprobarDominio() {
  const [dominio, setDominio] = useState('');
  const comprobar = useMutation({
    mutationFn: () => api.post<{ resultados: DisponibilidadDominio[] }>('/registrador/comprobar', { dominios: [dominio.trim().toLowerCase()] }),
  });

  return (
    <div className="flex flex-col gap-3">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (dominio.trim()) comprobar.mutate();
        }}
      >
        <div className="w-full sm:w-72">
          <Field label="Dominio">
            <input
              className="input font-mono text-xs"
              autoComplete="off"
              spellCheck={false}
              placeholder="Ej.: negocio.es"
              value={dominio}
              onChange={(e) => setDominio(e.target.value)}
            />
          </Field>
        </div>
        <Button type="submit" variant="secondary" loading={comprobar.isPending} disabled={!dominio.trim()}>
          Comprobar
        </Button>
      </form>
      {comprobar.isError && (
        <p role="alert" className="rounded-lg border border-err/30 bg-err/[.08] px-3 py-2 text-xs leading-5 text-err">
          {(comprobar.error as Error).message}
        </p>
      )}
      {comprobar.data?.resultados.map((r) => (
        <div
          key={r.dominio}
          role="status"
          className={cx(
            'rounded-lg border px-3 py-2 text-xs leading-5',
            r.libre ? 'border-ok/30 bg-ok/[.08] text-ok' : 'border-line bg-bg text-sub',
          )}
        >
          <span className="font-mono">{r.dominio}</span>:{' '}
          {r.libre ? 'libre' : 'no disponible'}
          {r.libre && r.precioCents != null && (
            <span className="tabular-nums">
              , {fmtEur.format(r.precioCents / 100)} el primer año
            </span>
          )}
          {r.registrador && <> en {r.registrador === 'cloudflare' ? 'Cloudflare' : 'Dondominio'}</>}
          {r.premium && ', precio especial'}
          {r.motivo && <> ({r.motivo})</>}
        </div>
      ))}
    </div>
  );
}
