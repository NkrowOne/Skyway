import { useEffect, useState } from 'react';
import { UseQueryResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Circle, FileText, KeyRound, Mail, Plus, Send, Trash2 } from 'lucide-react';
import { api } from '../api';
import { CertificadosSupresion } from '../components/cuenta/CertificadosSupresion';
import { FirmaAutomatica } from '../components/cuenta/FirmaAutomatica';
import { Button, ConfirmModal, CopyButton, EmptyState, ErrorState, Field, Modal, PageHeader, Segmented, Skeleton, StatusBadge, Toggle, useFlash, useToast } from '../components/ui';
import { INICIO_SERVICIOS, PortalKey, PortalSelfService, PortalSettings, QuoteSettings, RecurringStart, fecha, inicioServicios } from '../negocio';
import { AjustesRecomendaciones } from '../components/negocio/Recomendaciones';
import { BillingProfileResponse, MailwayConfigView } from '../types';
import { cx, timeAgo } from '../utils';

/*
 * Ajustes del «Área de clientes»: la conexión con la web pública (URL y claves
 * `skp_` con las que habla con Skyway), la clave de gestión `skg_` del panel de
 * Nubimio, los ajustes de los presupuestos y una lista de comprobación de lo
 * que falta para que todo funcione.
 */

export default function AreaClientesPage() {
  const perfil = useQuery({ queryKey: ['billing-profile'], queryFn: () => api.get<BillingProfileResponse>('/billing/profile') });
  const portal = useQuery({ queryKey: ['portal-settings'], queryFn: () => api.get<PortalSettings>('/portal-admin/settings') });
  const claves = useQuery({ queryKey: ['portal-keys'], queryFn: () => api.get<{ keys: PortalKey[] }>('/portal-admin/keys') });
  const gestion = useQuery({ queryKey: ['gestion-keys'], queryFn: () => api.get<{ keys: PortalKey[] }>('/gestion-admin/keys') });
  const mailway = useQuery({ queryKey: ['mailwayConfig'], queryFn: () => api.get<MailwayConfigView>('/mailway/config'), staleTime: 60_000 });

  return (
    <div className="mx-auto max-w-[960px] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        eyebrow="Negocio"
        title="Área de clientes"
        description="Conexión con la web pública, donde tus clientes revisan y aceptan presupuestos, consultan facturas y solicitan cambios, y ajustes de los presupuestos."
        className="mb-6"
      />
      <div className="flex flex-col gap-5">
        <Comprobacion
          perfil={perfil.data}
          portal={portal.data}
          claves={claves.data?.keys}
          gestion={gestion.data?.keys}
          mailway={mailway.data}
          cargando={perfil.isLoading || portal.isLoading || claves.isLoading}
        />
        <AjustesPortal q={portal} />
        <Autoservicio q={portal} />
        <Claves q={claves} />
        <PanelNubimio q={gestion} />
        <ClavesCaptacion />
        <BuzonesCaptacion />
        <DocumentosLegales />
        <FirmaAutomatica />
        <CertificadosSupresion />
        <AjustesPresupuestos />
        <AjustesRecomendaciones />
        <CorreoPrueba smtp={perfil.data?.smtp.configured ?? null} />
      </div>
    </div>
  );
}

// ---------- Lista de comprobación ----------

function Comprobacion({
  perfil,
  portal,
  claves,
  gestion,
  mailway,
  cargando,
}: {
  perfil?: BillingProfileResponse;
  portal?: PortalSettings;
  claves?: PortalKey[];
  gestion?: PortalKey[];
  mailway?: MailwayConfigView;
  cargando: boolean;
}) {
  const p = perfil?.profile;
  const items: { ok: boolean; texto: string; detalle: string; to: string; accion: string; opcional?: boolean }[] = [
    {
      ok: !!perfil?.smtp.configured,
      texto: 'Correo saliente configurado',
      detalle: 'Para enviar presupuestos, enlaces de acceso y avisos.',
      to: '/accounting?tab=ajustes#correo',
      accion: 'Configurar en Contabilidad',
    },
    {
      ok: !!p?.iban?.trim() && !!(p?.accountHolder?.trim() || p?.companyName?.trim()),
      texto: 'IBAN y titular de la cuenta bancaria',
      detalle: 'Los ve el cliente al aceptar para pagar por transferencia.',
      to: '/accounting?tab=ajustes#banco',
      accion: 'Completar en Contabilidad',
    },
    {
      ok: !!portal?.publicUrl?.trim(),
      texto: 'URL pública del Área de clientes',
      detalle: 'Con ella se construyen los enlaces de los presupuestos y de acceso.',
      to: '#portal',
      accion: 'Indicarla',
    },
    {
      ok: (claves ?? []).some((k) => k.status === 'active'),
      texto: 'Clave de conexión creada',
      detalle: 'La web pública la utiliza para comunicarse con Skyway.',
      to: '#claves',
      accion: 'Crear una clave',
    },
    {
      ok: !!mailway?.configured,
      texto: 'Mailway conectado',
      detalle: 'Opcional. Para que el cliente acceda al panel de su correo desde el Área de clientes.',
      to: '/settings',
      accion: 'Conectar en Ajustes',
      opcional: true,
    },
    {
      ok: (gestion ?? []).some((k) => k.status === 'active'),
      texto: 'Clave de gestión creada',
      detalle: 'Opcional. Para gestionar el negocio desde el panel de la web pública.',
      to: '#panel-nubimio',
      accion: 'Crear una clave',
      opcional: true,
    },
  ];
  const pendientes = items.filter((i) => !i.ok && !i.opcional).length;
  return (
    <section className="card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <h2 className="text-base font-semibold">Lista de comprobación</h2>
        {!cargando && <StatusBadge pill tone={pendientes === 0 ? 'ok' : 'warn'} label={pendientes === 0 ? 'Configuración completa' : `${pendientes} pendiente${pendientes === 1 ? '' : 's'}`} />}
      </div>
      {cargando ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : (
        <ul className="divide-y divide-line">
          {items.map((i) => (
            <li key={i.texto} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-start gap-2.5">
                {i.ok ? (
                  <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-ok" aria-label="Hecho" />
                ) : i.opcional ? (
                  <Circle size={16} className="mt-0.5 shrink-0 text-subtle" aria-label="Opcional" />
                ) : (
                  <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warn" aria-label="Pendiente" />
                )}
                <span className="min-w-0">
                  <span className="block text-sm text-txt">{i.texto}</span>
                  <span className="block text-xs text-subtle">{i.detalle}</span>
                </span>
              </div>
              {!i.ok &&
                (i.to.startsWith('#') ? (
                  <a href={i.to} className="shrink-0 pl-7 text-xs font-medium text-acc-soft hover:underline sm:pl-0">
                    {i.accion}
                  </a>
                ) : (
                  <Link to={i.to} className="shrink-0 pl-7 text-xs font-medium text-acc-soft hover:underline sm:pl-0">
                    {i.accion}
                  </Link>
                ))}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------- Ajustes del portal ----------

/**
 * Logotipo de la cabecera de los correos. La cabecera es tinta: el logotipo
 * tiene que ser claro (blanco). Se ve sobre ese fondo, como en el correo.
 */
function LogoCorreos({ custom }: { custom: boolean }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [version, setVersion] = useState(0);
  const listo = (r: PortalSettings) => {
    queryClient.setQueryData(['portal-settings'], r);
    setVersion((v) => v + 1);
  };
  const subir = useMutation({
    mutationFn: async (fichero: File) => {
      if (fichero.type !== 'image/png') throw new Error('El logotipo debe ser una imagen PNG.');
      if (fichero.size > 200 * 1024) throw new Error('El logotipo no puede pasar de 200 KB.');
      const bytes = new Uint8Array(await fichero.arrayBuffer());
      let binario = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binario += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return api.put<PortalSettings>('/portal-admin/logo', { png: btoa(binario) });
    },
    onSuccess: (r) => {
      listo(r);
      toast('Se ha guardado el logotipo de los correos', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const quitar = useMutation({
    mutationFn: () => api.del<PortalSettings>('/portal-admin/logo'),
    onSuccess: (r) => {
      listo(r);
      toast('Los correos vuelven a llevar el logotipo de Nubimio', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line p-3">
      <div>
        <span className="block text-sm font-medium">Logotipo de los correos</span>
        <span className="block text-xs text-subtle">
          PNG claro sobre fondo transparente, a doble tamaño (por ejemplo, 264 × 56 px), de 200 KB como máximo. Va incrustado en cada correo. {custom ? 'Logotipo actual: el que has subido.' : 'Logotipo actual: el de Nubimio.'}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex h-14 items-center rounded-md bg-[#131928] px-4">
          <img src={`/api/portal-admin/logo?v=${version}`} alt="Logotipo actual de los correos" className="h-7 w-auto" />
        </div>
        <label className="inline-flex h-9 cursor-pointer items-center justify-center rounded-lg border border-line bg-surface2 px-3 text-sm font-semibold text-txt hover:border-line2 hover:bg-surface3 focus-within:ring-2 focus-within:ring-acc">
          {subir.isPending ? 'Subiendo…' : 'Subir logotipo'}
          <input
            type="file"
            accept="image/png"
            className="sr-only"
            disabled={subir.isPending}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) subir.mutate(f);
            }}
          />
        </label>
        {custom && (
          <Button variant="ghost" onClick={() => quitar.mutate()} loading={quitar.isPending}>
            Usar el de Nubimio
          </Button>
        )}
      </div>
    </div>
  );
}

function AjustesPortal({ q }: { q: UseQueryResult<PortalSettings> }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [d, setD] = useState<PortalSettings | null>(null);
  const [saved, flash] = useFlash();
  useEffect(() => {
    if (q.data) setD(q.data);
  }, [q.data]);

  const esUrl = (v: string) => !v.trim() || /^https?:\/\/[^\s/]+[^\s]*$/.test(v.trim());
  const sinBarra = (v: string) => v.trim().replace(/\/+$/, '');
  const urlValida = esUrl(d?.publicUrl ?? '');
  const panelValido = !!d?.skywayUrlFromEnv || esUrl(d?.skywayUrl ?? '');
  const guardar = useMutation({
    // Solo los campos que el servidor admite: rechaza cualquier otro, y la
    // dirección del panel no se envía cuando la fija el dominio del servidor.
    mutationFn: () =>
      api.put<PortalSettings>('/portal-admin/settings', {
        publicUrl: sinBarra(d!.publicUrl),
        brandName: d!.brandName,
        supportEmail: d!.supportEmail,
        activity: d!.activity ?? '',
        loginEnabled: d!.loginEnabled,
        ssoEnabled: d!.ssoEnabled,
        ...(d!.skywayUrlFromEnv ? {} : { skywayUrl: sinBarra(d!.skywayUrl ?? '') }),
      }),
    onSuccess: (r) => {
      if (r && typeof r === 'object' && 'publicUrl' in r) queryClient.setQueryData(['portal-settings'], r);
      queryClient.invalidateQueries({ queryKey: ['portal-settings'] });
      flash();
      toast('Ajustes del Área de clientes guardados', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const dirty = !!d && !!q.data && JSON.stringify(d) !== JSON.stringify(q.data);
  const set = (patch: Partial<PortalSettings>) => setD((prev) => (prev ? { ...prev, ...patch } : prev));

  return (
    <section id="portal" className="card scroll-mt-20">
      <div className="border-b border-line px-4 py-3">
        <h2 className="text-base font-semibold">Conexión con la web pública</h2>
        <p className="mt-0.5 text-xs text-subtle">Dirección y marca con las que el cliente ve sus presupuestos y su área.</p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar los ajustes" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !d ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-32 w-full" />
        </div>
      ) : (
        <div className="flex flex-col gap-3.5 p-4">
          <Field
            label="URL pública"
            error={urlValida ? null : 'Indica una dirección completa, con https://'}
            hint="Por ejemplo, https://www.nubimio.com, sin barra final. Si se deja vacía, el Área de clientes no está conectada."
          >
            <input className="input font-mono" type="url" autoCapitalize="none" value={d.publicUrl} onChange={(e) => set({ publicUrl: e.target.value })} aria-invalid={!urlValida} placeholder="https://www.nubimio.com" />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Nombre de la marca" hint="Vacío = el nombre comercial del perfil fiscal o, si no hay, «Nubimio». Nunca la razón social.">
              <input className="input" value={d.brandName} onChange={(e) => set({ brandName: e.target.value })} />
            </Field>
            <Field label="Correo electrónico de soporte" hint="Dirección de respuesta de los correos al cliente.">
              <input className="input" type="email" autoCapitalize="none" value={d.supportEmail} onChange={(e) => set({ supportEmail: e.target.value })} />
            </Field>
          </div>
          <Field label="Actividad" hint="Aparece junto a la marca en el pie de los correos, por ejemplo «Webs, correo profesional y agentes de IA». El WhatsApp del pie es el número público de Ajustes → WhatsApp.">
              <input className="input" maxLength={120} value={d.activity ?? ''} onChange={(e) => set({ activity: e.target.value })} />
            </Field>
          <LogoCorreos custom={!!d.customLogo} />
          <Field
            label="Dirección del panel de Skyway"
            error={panelValido ? null : 'Indica una dirección completa, con https://'}
            hint={
              d.skywayUrlFromEnv
                ? 'La determina el dominio del servidor. El cliente accede a ella con «Acceso directo».'
                : 'El cliente accede a ella con «Acceso directo». Sin ella, ese acceso no se ofrece.'
            }
          >
            <input
              className="input font-mono"
              type="url"
              autoCapitalize="none"
              value={d.skywayUrl ?? ''}
              onChange={(e) => set({ skywayUrl: e.target.value })}
              aria-invalid={!panelValido}
              disabled={!!d.skywayUrlFromEnv}
              placeholder="https://panel.ejemplo.com"
            />
          </Field>
          <div className="flex flex-col divide-y divide-line rounded-lg border border-line">
            <label className="flex items-start justify-between gap-3 px-3 py-2.5">
              <span className="min-w-0">
                <span className="block text-sm">Acceso con enlace por correo</span>
                <span className="block text-xs text-subtle">El cliente escribe su correo y recibe un enlace de un solo uso para acceder.</span>
              </span>
              <Toggle checked={d.loginEnabled} onChange={(v) => set({ loginEnabled: v })} label="Acceso con enlace por correo" />
            </label>
            <label className="flex items-start justify-between gap-3 px-3 py-2.5">
              <span className="min-w-0">
                <span className="block text-sm">Acceso directo a Skyway y al correo</span>
                <span className="block text-xs text-subtle">Desde el Área de clientes, el propietario abre su panel de Skyway o de Mailway sin otra contraseña.</span>
              </span>
              <Toggle checked={d.ssoEnabled} onChange={(v) => set({ ssoEnabled: v })} label="Acceso directo a Skyway y al correo" />
            </label>
          </div>
          <div className="flex justify-end gap-2">
            {dirty && (
              <Button variant="ghost" onClick={() => setD(q.data!)}>
                Descartar
              </Button>
            )}
            <Button onClick={() => guardar.mutate()} loading={guardar.isPending} success={saved && !dirty} disabled={!dirty || !urlValida || !panelValido}>
              Guardar
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

// ---------- Autoservicio del cliente ----------

const AUTOSERVICIO: { key: keyof PortalSelfService; titulo: string; texto: string }[] = [
  { key: 'ai', titulo: 'IA', texto: 'Crear y revocar sus claves de IA.' },
  { key: 'mail', titulo: 'Correo', texto: 'Crear buzones y alias, cambiar contraseñas, suspender y eliminar buzones, dentro de su plan.' },
  { key: 'team', titulo: 'Equipo', texto: 'Añadir y retirar personas de su cuenta y enviarles el enlace de contraseña.' },
];

function Autoservicio({ q }: { q: UseQueryResult<PortalSettings> }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const guardar = useMutation({
    mutationFn: (patch: Partial<PortalSelfService>) => api.put<PortalSettings>('/portal-admin/settings', { selfService: patch }),
    onSuccess: (r) => {
      if (r && typeof r === 'object' && 'publicUrl' in r) queryClient.setQueryData(['portal-settings'], r);
      queryClient.invalidateQueries({ queryKey: ['portal-settings'] });
      toast('Autoservicio actualizado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const actual = q.data?.selfService;
  return (
    <section id="autoservicio" className="card scroll-mt-20">
      <div className="border-b border-line px-4 py-3">
        <h2 className="text-base font-semibold">Gestiones disponibles para el cliente</h2>
        <p className="mt-0.5 text-xs text-subtle">Cada cambio se guarda automáticamente y se aplica en el Área de clientes y en el panel. Con una gestión desactivada, el cliente solo puede consultar y tú haces los cambios.</p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar los ajustes" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !actual ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-line">
          {AUTOSERVICIO.map((o) => (
            <label key={o.key} className="flex items-start justify-between gap-3 px-4 py-3">
              <span className="min-w-0">
                <span className="block text-sm">{o.titulo}</span>
                <span className="block text-xs text-subtle">{o.texto}</span>
              </span>
              <Toggle checked={actual[o.key]} disabled={guardar.isPending} onChange={(v) => guardar.mutate({ [o.key]: v })} label={`${o.titulo}: ${o.texto}`} />
            </label>
          ))}
        </div>
      )}
    </section>
  );
}

// ---------- Claves skp_ ----------

function Claves({ q }: { q: UseQueryResult<{ keys: PortalKey[] }> }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [creando, setCreando] = useState(false);
  const [nombre, setNombre] = useState('');
  const [nueva, setNueva] = useState<string | null>(null);
  const [revocando, setRevocando] = useState<PortalKey | null>(null);

  const crear = useMutation({
    mutationFn: () => api.post<{ key: string; info: PortalKey }>('/portal-admin/keys', { name: nombre.trim() }),
    onSuccess: (r) => {
      setCreando(false);
      setNombre('');
      setNueva(r.key);
      queryClient.invalidateQueries({ queryKey: ['portal-keys'] });
    },
  });
  const revocar = useMutation({
    mutationFn: (id: string) => api.del(`/portal-admin/keys/${id}`),
    onSuccess: () => {
      setRevocando(null);
      toast('La clave se ha revocado y ya no funciona', 'ok');
      queryClient.invalidateQueries({ queryKey: ['portal-keys'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const keys = q.data?.keys ?? [];
  return (
    <section id="claves" className="card scroll-mt-20">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Claves de conexión</h2>
          <p className="mt-0.5 text-xs text-subtle">
            La web pública guarda una en <span className="font-mono">SKYWAY_PORTAL_KEY</span>. Solo dan acceso a la API del Área de clientes.
          </p>
        </div>
        <Button size="sm" onClick={() => setCreando(true)}>
          <Plus size={13} /> Crear clave
        </Button>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar las claves" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : q.isLoading ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          <Skeleton className="h-10 w-full" />
        </div>
      ) : keys.length === 0 ? (
        <EmptyState compact icon={<KeyRound />} title="No hay claves" description="Crea una y guárdala en la configuración de la web pública." />
      ) : (
        <ul className="divide-y divide-line">
          {keys.map((k) => {
            const activa = k.status === 'active';
            return (
              <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium">{k.name}</span>
                    <span className="font-mono text-xs text-subtle">{k.prefix}…</span>
                    <StatusBadge tone={activa ? 'ok' : 'neutral'} label={activa ? 'Activa' : 'Revocada'} />
                  </p>
                  <p className="text-xs text-subtle">
                    Creada el {fecha(k.createdAt)} · {k.lastUsedAt ? `último uso ${timeAgo(k.lastUsedAt)}` : 'sin usar todavía'}
                  </p>
                </div>
                {activa && (
                  <Button size="sm" variant="danger" onClick={() => setRevocando(k)}>
                    <Trash2 size={13} /> Revocar
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <Modal open={creando} onClose={() => setCreando(false)} title="Crear clave de conexión">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (nombre.trim()) crear.mutate();
          }}
        >
          <Field label="Nombre" hint="Para reconocerla después. Por ejemplo: «Web de Nubimio».">
            <input className="input" value={nombre} onChange={(e) => setNombre(e.target.value)} autoFocus maxLength={80} />
          </Field>
          {crear.isError && (
            <p role="alert" className="text-sm text-err">
              {(crear.error as Error).message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setCreando(false)}>
              Cancelar
            </Button>
            <Button type="submit" loading={crear.isPending} disabled={!nombre.trim()}>
              Crear clave
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={!!nueva} onClose={() => setNueva(null)} title="Clave creada">
        {nueva && (
          <div className="flex flex-col gap-3">
            <p className="flex items-start gap-2 text-sm text-txt">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              Cópiala ahora y guárdala en la web pública: no se volverá a mostrar.
            </p>
            <div className="flex items-center gap-1 rounded-lg border border-line bg-surface2/60 pl-3">
              <code className="min-w-0 flex-1 break-all py-2 font-mono text-xs">{nueva}</code>
              <CopyButton value={nueva} title="Copiar clave" />
            </div>
            <div className="flex justify-end">
              <Button onClick={() => setNueva(null)}>Cerrar</Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={!!revocando}
        onClose={() => setRevocando(null)}
        onConfirm={() => revocando && revocar.mutate(revocando.id)}
        title="Revocar clave"
        message={`La clave «${revocando?.name ?? ''}» dejará de funcionar de inmediato. Si la web pública la está usando, el Área de clientes dejará de estar disponible hasta que configures otra.`}
        confirmLabel="Revocar"
        loading={revocar.isPending}
      />
    </section>
  );
}

// ---------- Panel de Nubimio: claves de gestión skg_ ----------

function PanelNubimio({ q }: { q: UseQueryResult<{ keys: PortalKey[] }> }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [creando, setCreando] = useState(false);
  const [nombre, setNombre] = useState('');
  const [nueva, setNueva] = useState<string | null>(null);
  const [revocando, setRevocando] = useState<PortalKey | null>(null);

  // Con la primera clave aparece «Panel de Nubimio» en el menú, y sin ninguna se va.
  const refrescar = () => {
    queryClient.invalidateQueries({ queryKey: ['gestion-keys'] });
    queryClient.invalidateQueries({ queryKey: ['cuenta'] });
  };
  const crear = useMutation({
    mutationFn: () => api.post<{ key: PortalKey; secret: string }>('/gestion-admin/keys', { name: nombre.trim() }),
    onSuccess: (r) => {
      setCreando(false);
      setNombre('');
      setNueva(r.secret);
      refrescar();
    },
  });
  const revocar = useMutation({
    mutationFn: (id: string) => api.del(`/gestion-admin/keys/${id}`),
    onSuccess: () => {
      setRevocando(null);
      toast('La clave se ha revocado y ya no funciona', 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const keys = q.data?.keys ?? [];
  return (
    <section id="panel-nubimio" className="card scroll-mt-20">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="text-base font-semibold">Panel de Nubimio</h2>
          <p className="mt-0.5 text-xs leading-5 text-subtle">
            Con una clave de gestión, el panel de la web pública administra el negocio: cuentas, presupuestos, facturas, catálogo, correo y consumo. La web la guarda en{' '}
            <span className="font-mono">SKYWAY_GESTION_KEY</span>, junto a <span className="font-mono">SKYWAY_URL</span>.
          </p>
          <p className="text-xs leading-5 text-subtle">
            No da acceso a proyectos, servicios, despliegues ni variables, no crea credenciales y no cambia la cuenta bancaria, Stripe ni el correo saliente.
          </p>
        </div>
        <Button size="sm" onClick={() => setCreando(true)}>
          <Plus size={13} /> Crear clave
        </Button>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar las claves de gestión" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : q.isLoading ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          <Skeleton className="h-10 w-full" />
        </div>
      ) : keys.length === 0 ? (
        <EmptyState compact icon={<KeyRound />} title="No hay claves de gestión" description="Crea una y guárdala en la configuración de la web pública para activar su panel." />
      ) : (
        <ul className="divide-y divide-line">
          {keys.map((k) => {
            const activa = k.status === 'active';
            return (
              <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="min-w-0 break-words font-medium">{k.name}</span>
                    <span className="font-mono text-xs text-subtle">{k.prefix}…</span>
                    <StatusBadge tone={activa ? 'ok' : 'neutral'} label={activa ? 'Activa' : 'Revocada'} />
                  </p>
                  <p className="text-xs text-subtle">
                    Creada el {fecha(k.createdAt)} · {k.lastUsedAt ? `último uso ${timeAgo(k.lastUsedAt)}` : 'sin usar todavía'}
                  </p>
                </div>
                {activa && (
                  <Button size="sm" variant="danger" onClick={() => setRevocando(k)}>
                    <Trash2 size={13} /> Revocar
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <Modal open={creando} onClose={() => setCreando(false)} title="Crear clave de gestión">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (nombre.trim()) crear.mutate();
          }}
        >
          <Field label="Nombre" hint="Para reconocerla después. Por ejemplo: «Panel de Nubimio».">
            <input className="input" value={nombre} onChange={(e) => setNombre(e.target.value)} autoFocus maxLength={80} />
          </Field>
          {crear.isError && (
            <p role="alert" className="text-sm text-err">
              {(crear.error as Error).message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setCreando(false)}>
              Cancelar
            </Button>
            <Button type="submit" loading={crear.isPending} disabled={!nombre.trim()}>
              Crear clave
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={!!nueva} onClose={() => setNueva(null)} title="Clave de gestión creada">
        {nueva && (
          <div className="flex flex-col gap-3">
            <p className="flex items-start gap-2 text-sm text-txt">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              <span>
                Cópiala ahora y guárdala en <span className="font-mono">SKYWAY_GESTION_KEY</span> de la web pública: no se volverá a mostrar.
              </span>
            </p>
            <div className="flex items-center gap-1 rounded-lg border border-line bg-surface2/60 pl-3">
              <code className="min-w-0 flex-1 break-all py-2 font-mono text-xs">{nueva}</code>
              <CopyButton value={nueva} title="Copiar clave" />
            </div>
            <div className="flex justify-end">
              <Button onClick={() => setNueva(null)}>Cerrar</Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={!!revocando}
        onClose={() => setRevocando(null)}
        onConfirm={() => revocando && revocar.mutate(revocando.id)}
        title="Revocar clave de gestión"
        message={`La clave «${revocando?.name ?? ''}» dejará de funcionar de inmediato. Si la web pública la está usando, su panel dejará de estar disponible hasta que configures otra.`}
        confirmLabel="Revocar"
        loading={revocar.isPending}
      />
    </section>
  );
}

// ---------- Claves de captación ----------

interface CaptacionKey {
  id: string;
  name: string;
  prefix: string;
  status: 'active' | 'expired' | 'revoked';
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  readsReplies: boolean;
}

const ESTADO_CLAVE_CAPTACION: Record<CaptacionKey['status'], { tone: 'ok' | 'neutral' | 'warn'; label: string }> = {
  active: { tone: 'ok', label: 'Activa' },
  expired: { tone: 'warn', label: 'Caducada' },
  revoked: { tone: 'neutral', label: 'Revocada' },
};

/**
 * Clave `skc_` de la herramienta de prospección de Nubimio: guarda las
 * oportunidades de captación y consulta las bajas, y nada más. Caduca siempre.
 */
function ClavesCaptacion() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['captacion-keys'], queryFn: () => api.get<{ keys: CaptacionKey[] }>('/captacion-admin/keys') });
  const [creando, setCreando] = useState(false);
  const [nombre, setNombre] = useState('');
  const [dias, setDias] = useState('90');
  const [leeRespuestas, setLeeRespuestas] = useState(false);
  const [nueva, setNueva] = useState<string | null>(null);
  const [revocando, setRevocando] = useState<CaptacionKey | null>(null);

  const refrescar = () => queryClient.invalidateQueries({ queryKey: ['captacion-keys'] });
  const crear = useMutation({
    mutationFn: () => api.post<{ key: CaptacionKey; secret: string }>('/captacion-admin/keys', { name: nombre.trim(), dias: Number(dias), leeRespuestas }),
    onSuccess: (r) => {
      setCreando(false);
      setNombre('');
      setLeeRespuestas(false);
      setNueva(r.secret);
      refrescar();
    },
  });
  const revocar = useMutation({
    mutationFn: (id: string) => api.del(`/captacion-admin/keys/${id}`),
    onSuccess: () => {
      setRevocando(null);
      toast('La clave se ha revocado y ya no funciona', 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const diasValidos = /^\d+$/.test(dias) && Number(dias) >= 1 && Number(dias) <= 365;
  const keys = q.data?.keys ?? [];
  return (
    <section id="captacion" className="card scroll-mt-20">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="text-base font-semibold">Captación</h2>
          <p className="mt-0.5 text-xs leading-5 text-subtle">
            La herramienta de prospección guarda aquí las oportunidades y consulta las bajas antes de preparar un correo. Lee la clave de{' '}
            <span className="font-mono">SKYWAY_CAPTACION_KEY</span>, junto a <span className="font-mono">SKYWAY_URL</span>, en los ajustes del entorno donde se ejecuta.
          </p>
          <p className="text-xs leading-5 text-subtle">
            Solo abre las oportunidades y las bajas y, si se marca al crearla, las respuestas de los buzones: no lee cuentas ni facturas, no elimina ni lista bajas y caduca siempre.
          </p>
        </div>
        <Button size="sm" onClick={() => setCreando(true)}>
          <Plus size={13} /> Crear clave
        </Button>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar las claves de captación" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : q.isLoading ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          <Skeleton className="h-10 w-full" />
        </div>
      ) : keys.length === 0 ? (
        <EmptyState compact icon={<KeyRound />} title="No hay claves de captación" description="Crea una y guárdala en los ajustes del entorno de la herramienta de prospección." />
      ) : (
        <ul className="divide-y divide-line">
          {keys.map((k) => {
            const estado = ESTADO_CLAVE_CAPTACION[k.status];
            return (
              <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="min-w-0 break-words font-medium">{k.name}</span>
                    <span className="font-mono text-xs text-subtle">{k.prefix}…</span>
                    <StatusBadge tone={estado.tone} label={estado.label} />
                    {k.readsReplies && <StatusBadge tone="neutral" label="Lee las respuestas" />}
                  </p>
                  <p className="text-xs text-subtle">
                    Creada el {fecha(k.createdAt)} · caduca el {fecha(k.expiresAt)} · {k.lastUsedAt ? `último uso ${timeAgo(k.lastUsedAt)}` : 'sin usar todavía'}
                  </p>
                </div>
                {k.status === 'active' && (
                  <Button size="sm" variant="danger" onClick={() => setRevocando(k)}>
                    <Trash2 size={13} /> Revocar
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <Modal open={creando} onClose={() => setCreando(false)} title="Crear clave de captación">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (nombre.trim() && diasValidos) crear.mutate();
          }}
        >
          <Field label="Nombre" hint="Para reconocerla después. Por ejemplo: «Prospección».">
            <input className="input" value={nombre} onChange={(e) => setNombre(e.target.value)} autoFocus maxLength={80} />
          </Field>
          <Field label="Días de validez" hint="Entre 1 y 365. Al caducar, crea otra y cámbiala en el entorno.">
            <input className="input" inputMode="numeric" value={dias} onChange={(e) => setDias(e.target.value)} maxLength={3} />
          </Field>
          <label className="flex items-start justify-between gap-3 rounded-lg border border-line px-3 py-2.5">
            <span className="min-w-0">
              <span className="block text-sm">Puede leer las respuestas</span>
              <span className="block text-xs text-subtle">Solo para Atención al cliente: muestra de qué negocio es cada respuesta, de qué tipo y un resumen, sin el mensaje ni datos personales.</span>
            </span>
            <Toggle checked={leeRespuestas} onChange={setLeeRespuestas} label="Puede leer las respuestas" />
          </label>
          {crear.isError && (
            <p role="alert" className="text-sm text-err">
              {(crear.error as Error).message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setCreando(false)}>
              Cancelar
            </Button>
            <Button type="submit" loading={crear.isPending} disabled={!nombre.trim() || !diasValidos}>
              Crear clave
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={!!nueva} onClose={() => setNueva(null)} title="Clave de captación creada">
        {nueva && (
          <div className="flex flex-col gap-3">
            <p className="flex items-start gap-2 text-sm text-txt">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              <span>
                Cópiala ahora y guárdala en <span className="font-mono">SKYWAY_CAPTACION_KEY</span> de los ajustes del entorno: no se volverá a mostrar.
              </span>
            </p>
            <div className="flex items-center gap-1 rounded-lg border border-line bg-surface2/60 pl-3">
              <code className="min-w-0 flex-1 break-all py-2 font-mono text-xs">{nueva}</code>
              <CopyButton value={nueva} title="Copiar clave" />
            </div>
            <div className="flex justify-end">
              <Button onClick={() => setNueva(null)}>Cerrar</Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={!!revocando}
        onClose={() => setRevocando(null)}
        onConfirm={() => revocando && revocar.mutate(revocando.id)}
        title="Revocar clave de captación"
        message={`La clave «${revocando?.name ?? ''}» dejará de funcionar de inmediato. La herramienta de prospección no podrá guardar oportunidades ni preparar correos hasta que configures otra.`}
        confirmLabel="Revocar"
        loading={revocar.isPending}
      />
    </section>
  );
}

// ---------- Buzones de captación y soporte ----------

interface BuzonCaptacion {
  uso: 'captacion' | 'soporte' | 'envio';
  buzon: string | null;
  leidoAt: number | null;
  error: string | null;
  puedeEnviar: boolean;
}

const TEXTO_BUZON: Record<BuzonCaptacion['uso'], { titulo: string; texto: string }> = {
  captacion: { titulo: 'Respuestas a las propuestas', texto: 'Une cada respuesta a su oportunidad y registra las bajas.' },
  soporte: { titulo: 'Soporte', texto: 'Los correos de los clientes, para Atención al cliente.' },
  envio: { titulo: 'Envío de propuestas', texto: 'Detecta los correos devueltos: con uno, no sale ninguna propuesta más ese día.' },
};

/**
 * Los tres buzones que Skyway lee en solo lectura. Basta la dirección: la
 * contraseña de aplicación la crea Skyway en Mailway y no la ve nadie.
 */
function BuzonesCaptacion() {
  const q = useQuery({ queryKey: ['captacion-buzones'], queryFn: () => api.get<{ buzones: BuzonCaptacion[] }>('/captacion-admin/buzones') });
  return (
    <section id="buzones" className="card scroll-mt-20">
      <div className="border-b border-line px-4 py-3">
        <h2 className="text-base font-semibold">Buzones de respuestas</h2>
        <p className="mt-0.5 text-xs leading-5 text-subtle">
          Skyway los lee cada 10 minutos, sin eliminar ni marcar ningún mensaje. Cada respuesta la revisa y la envía una persona desde el panel de Nubimio. Escribe la dirección del buzón: las claves para leer y contestar las crea Skyway en Mailway y no se muestran.
        </p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar los buzones" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : q.isLoading ? (
        <div className="flex flex-col gap-3 p-4" aria-busy>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : (
        <ul className="divide-y divide-line">
          {(q.data?.buzones ?? []).map((b) => (
            <FilaBuzon key={b.uso} b={b} />
          ))}
        </ul>
      )}
      <LecturaAgentes />
    </section>
  );
}

function LecturaAgentes() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['correo-agentes'], queryFn: () => api.get<{ activa: boolean }>('/correo-agentes') });
  const cambiar = useMutation({
    mutationFn: (activa: boolean) => api.put<{ activa: boolean }>('/correo-agentes', { activa }),
    onSuccess: (r) => {
      queryClient.setQueryData(['correo-agentes'], r);
      toast(r.activa ? 'Lectura activada' : 'Lectura desactivada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  return (
    <div className="border-t border-line px-4 py-3">
      {q.isError ? (
        <ErrorState compact title="No se ha podido cargar la lectura por los agentes" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : q.isLoading ? (
        <Skeleton className="h-6 w-64" />
      ) : (
        <div className="flex items-center justify-between gap-4">
          <p className="text-sm font-medium">Lectura del correo de Nubimio por los agentes</p>
          <Toggle checked={q.data?.activa ?? false} disabled={cambiar.isPending} onChange={(v) => cambiar.mutate(v)} label="Lectura del correo de Nubimio por los agentes" />
        </div>
      )}
      <p className="mt-1 text-xs leading-5 text-subtle">
        Reciben los avisos automáticos sin códigos ni enlaces, y una copia sin datos personales de lo que escriben las personas. Las solicitudes de datos, las reclamaciones y los temas delicados solo los abre una persona.
      </p>
    </div>
  );
}

/** `sinRevocar`: credenciales anteriores que siguen activas en Mailway. */
interface RespuestaBuzones {
  buzones: BuzonCaptacion[];
  sinRevocar: ('contrasena' | 'clave')[];
}

function FilaBuzon({ b }: { b: BuzonCaptacion }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [buzon, setBuzon] = useState(b.buzon ?? '');
  const [quitando, setQuitando] = useState(false);
  const { titulo, texto } = TEXTO_BUZON[b.uso];
  // Una credencial que sigue activa en Mailway no se puede callar: hay que revocarla allí.
  const avisar = (hecho: string, sinRevocar: RespuestaBuzones['sinRevocar']) => {
    const nombres = sinRevocar.map((c) => (c === 'contrasena' ? 'la contraseña de aplicación anterior' : 'la clave de envío anterior'));
    if (nombres.length === 0) toast(hecho, 'ok');
    else toast(`${hecho}, pero no se ha podido revocar ${nombres.join(' ni ')}. Hay que revocarla en Mailway.`, 'err');
  };
  const poner = (r: { buzones: BuzonCaptacion[] }) => queryClient.setQueryData(['captacion-buzones'], { buzones: r.buzones });
  const conectar = useMutation({
    mutationFn: () => api.post<RespuestaBuzones>(`/captacion-admin/buzones/${b.uso}/conectar`, { buzon: buzon.trim() }),
    onSuccess: (r) => {
      poner(r);
      avisar('Buzón conectado', r.sinRevocar);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const quitar = useMutation({
    mutationFn: () => api.del<RespuestaBuzones>(`/captacion-admin/buzones/${b.uso}`),
    onSuccess: (r) => {
      setQuitando(false);
      setBuzon('');
      poner(r);
      avisar('Buzón desconectado', r.sinRevocar);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  return (
    <li className="flex flex-col gap-2 px-4 py-3">
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{titulo}</span>
        <StatusBadge tone={b.error ? 'warn' : b.buzon ? 'ok' : 'neutral'} label={b.error ? 'Con error' : b.buzon ? 'Conectado' : 'Sin conectar'} />
      </p>
      <p className="text-xs text-subtle">
        {texto} {b.buzon && (b.leidoAt ? `Última lectura ${timeAgo(b.leidoAt)}.` : 'Todavía no se ha leído.')}
      </p>
      {b.buzon && !b.puedeEnviar && b.uso !== 'envio' && <p className="text-xs text-warn">Se puede leer, pero no contestar. Pulsa «Volver a conectar».</p>}
      {b.error && (
        <p role="alert" className="break-words text-xs text-err">
          {b.error}
        </p>
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (buzon.trim()) conectar.mutate();
        }}
      >
        <Field label="Buzón en Mailway">
          <input className="input" type="email" autoComplete="off" maxLength={200} value={buzon} onChange={(e) => setBuzon(e.target.value)} />
        </Field>
        <Button type="submit" size="sm" loading={conectar.isPending} disabled={!buzon.trim()}>
          {b.buzon ? 'Volver a conectar' : 'Conectar'}
        </Button>
        {b.buzon && (
          <Button type="button" size="sm" variant="danger" onClick={() => setQuitando(true)}>
            Desconectar
          </Button>
        )}
      </form>
      <ConfirmModal
        open={quitando}
        onClose={() => setQuitando(false)}
        onConfirm={() => quitar.mutate()}
        title="Desconectar el buzón"
        message={
          b.uso === 'captacion'
            ? 'Las respuestas a las propuestas dejarán de leerse y ninguna propuesta se cerrará por falta de respuesta.'
            : b.uso === 'envio'
              ? 'Skyway dejará de detectar los correos devueltos. Antes de cada envío habrá que revisar el buzón manualmente.'
              : 'Los correos de soporte dejarán de verse en Skyway. Seguirán en el buzón.'
        }
        confirmLabel="Desconectar"
        loading={quitar.isPending}
      />
    </li>
  );
}

// ---------- Ajustes de presupuestos ----------

const AL_ACEPTAR: { key: QuoteSettings['onAccept']; label: string; texto: string }[] = [
  { key: 'draft', label: 'Crear borrador', texto: 'El sistema crea el borrador de la factura del pago al aceptar y te avisa. Tú revisas y emites la factura.' },
  { key: 'issue', label: 'Emitir factura', texto: 'Se crea y se emite la factura (y se envía si el envío automático está activo). Si faltan datos fiscales, queda como borrador.' },
  { key: 'none', label: 'No facturar', texto: 'No se crea factura en Skyway: el cliente solo ve las instrucciones de pago.' },
];

interface PresDraft {
  validDays: string;
  defaultIntro: string;
  defaultTerms: string;
  mailOnlyTerms: string;
  mailDomainTerms: string;
  domainTerms: string;
  onAccept: QuoteSettings['onAccept'];
  reminderDays: string;
  defaultStart: RecurringStart;
  paymentReminderDays: string;
  cancelUnpaidDays: string;
  notifyEmail: string;
  autoQuoteUpgrades: boolean;
  acuseSolicitudes: boolean;
}

const aDraft = (s: QuoteSettings): PresDraft => ({
  ...s,
  validDays: String(s.validDays),
  reminderDays: String(s.reminderDays),
  defaultStart: s.defaultStart ?? 'on_payment',
  paymentReminderDays: String(s.paymentReminderDays ?? 3),
  cancelUnpaidDays: String(s.cancelUnpaidDays ?? 30),
  autoQuoteUpgrades: s.autoQuoteUpgrades === true,
  acuseSolicitudes: s.acuseSolicitudes === true,
});

function AjustesPresupuestos() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['quote-settings'], queryFn: () => api.get<QuoteSettings>('/quotes/settings') });
  const [d, setD] = useState<PresDraft | null>(null);
  const [saved, flash] = useFlash();
  useEffect(() => {
    if (q.data) setD(aDraft(q.data));
  }, [q.data]);

  const validDays = Number(d?.validDays);
  const reminderDays = Number(d?.reminderDays);
  const paymentReminderDays = Number(d?.paymentReminderDays);
  const cancelUnpaidDays = Number(d?.cancelUnpaidDays);
  const errs = {
    validDays: Number.isInteger(validDays) && validDays >= 1 && validDays <= 365 ? null : 'Entre 1 y 365',
    reminderDays: Number.isInteger(reminderDays) && reminderDays >= 0 && reminderDays <= 60 ? null : 'Entre 0 y 60',
    paymentReminderDays: Number.isInteger(paymentReminderDays) && paymentReminderDays >= 0 && paymentReminderDays <= 60 ? null : 'Entre 0 y 60',
    cancelUnpaidDays: d?.cancelUnpaidDays.trim() && Number.isInteger(cancelUnpaidDays) && cancelUnpaidDays >= 0 && cancelUnpaidDays <= 365 ? null : 'Entre 0 y 365',
    notifyEmail: !d?.notifyEmail.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.notifyEmail.trim()) ? null : 'Correo electrónico no válido',
  };
  const valido = !errs.validDays && !errs.reminderDays && !errs.paymentReminderDays && !errs.cancelUnpaidDays && !errs.notifyEmail;
  const dirty = !!d && !!q.data && JSON.stringify(d) !== JSON.stringify(aDraft(q.data));

  const guardar = useMutation({
    mutationFn: () =>
      api.put<QuoteSettings>('/quotes/settings', {
        validDays,
        reminderDays,
        defaultIntro: d!.defaultIntro,
        defaultTerms: d!.defaultTerms,
        mailOnlyTerms: d!.mailOnlyTerms,
        mailDomainTerms: d!.mailDomainTerms,
        domainTerms: d!.domainTerms,
        onAccept: d!.onAccept,
        defaultStart: d!.defaultStart,
        paymentReminderDays,
        cancelUnpaidDays,
        notifyEmail: d!.notifyEmail.trim(),
        autoQuoteUpgrades: d!.autoQuoteUpgrades,
        acuseSolicitudes: d!.acuseSolicitudes,
      }),
    onSuccess: (r) => {
      if (r && typeof r === 'object' && 'validDays' in r) queryClient.setQueryData(['quote-settings'], r);
      queryClient.invalidateQueries({ queryKey: ['quote-settings'] });
      flash();
      toast('Ajustes de presupuestos guardados', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const set = (patch: Partial<PresDraft>) => setD((prev) => (prev ? { ...prev, ...patch } : prev));

  return (
    <section className="card">
      <div className="border-b border-line px-4 py-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <FileText size={15} className="text-acc-soft" aria-hidden /> Presupuestos
        </h2>
        <p className="mt-0.5 text-xs text-subtle">Valores por defecto de los presupuestos nuevos y qué ocurre cuando el cliente acepta.</p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar los ajustes de presupuestos" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !d ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-40 w-full" />
        </div>
      ) : (
        <div className="flex flex-col gap-3.5 p-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Validez (días)" error={errs.validDays}>
              <input className="input tnum" inputMode="numeric" value={d.validDays} onChange={(e) => set({ validDays: e.target.value })} aria-invalid={!!errs.validDays} />
            </Field>
            <Field label="Recordatorio (días antes)" error={errs.reminderDays} hint="0 = sin recordatorio">
              <input className="input tnum" inputMode="numeric" value={d.reminderDays} onChange={(e) => set({ reminderDays: e.target.value })} aria-invalid={!!errs.reminderDays} />
            </Field>
            <Field label="Correo de avisos" error={errs.notifyEmail} hint="Vacío = el del perfil fiscal">
              <input className="input" type="email" autoCapitalize="none" value={d.notifyEmail} onChange={(e) => set({ notifyEmail: e.target.value })} aria-invalid={!!errs.notifyEmail} />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <Field label="Inicio de las cuotas y los servicios" group hint={`Para los presupuestos nuevos; cada uno puede cambiarlo. ${inicioServicios(d.defaultStart).texto}`}>
              <Segmented
                size="sm"
                label="Inicio de las cuotas y los servicios"
                value={d.defaultStart}
                onChange={(k) => set({ defaultStart: k })}
                options={INICIO_SERVICIOS.map((o) => ({ key: o.key, label: o.label }))}
                className="max-w-full overflow-x-auto"
              />
            </Field>
            <Field label="Recordar el pago (días)" error={errs.paymentReminderDays} hint="Días tras aceptar. El recordatorio se repite a la semana. 0 = sin recordatorio">
              <input
                className="input tnum"
                inputMode="numeric"
                value={d.paymentReminderDays}
                onChange={(e) => set({ paymentReminderDays: e.target.value })}
                aria-invalid={!!errs.paymentReminderDays}
              />
            </Field>
          </div>
          <Field
            label="Cancelar el pedido sin pagar (días)"
            error={errs.cancelUnpaidDays}
            hint="Días tras aceptar sin que conste el pago. Solo afecta a los pedidos que esperan al cobro para empezar. La administración recibe un aviso. Debe coincidir con las condiciones del presupuesto. 0 = no cancelar."
          >
            <input
              className="input tnum"
              inputMode="numeric"
              value={d.cancelUnpaidDays}
              onChange={(e) => set({ cancelUnpaidDays: e.target.value })}
              aria-invalid={!!errs.cancelUnpaidDays}
            />
          </Field>
          <Field label="Al aceptar el cliente" group hint={AL_ACEPTAR.find((o) => o.key === d.onAccept)?.texto}>
            <Segmented
              size="sm"
              label="Al aceptar el cliente"
              value={d.onAccept}
              onChange={(k) => set({ onAccept: k })}
              options={AL_ACEPTAR.map((o) => ({ key: o.key, label: o.label }))}
              className="max-w-full overflow-x-auto"
            />
          </Field>
          <label className="flex items-start justify-between gap-3 rounded-lg border border-line px-3 py-2.5">
            <span className="min-w-0">
              <span className="block text-sm">Preparar el presupuesto automáticamente cuando el cliente pide una ampliación</span>
              <span className="block text-xs text-subtle">
                Con este ajuste, el cliente recibe al momento un presupuesto con los precios del catálogo y los servicios se activan cuando acepta. Sin él, la petición llega a «Solicitudes» y la gestionas tú.
              </span>
            </span>
            <Toggle checked={d.autoQuoteUpgrades} onChange={(v) => set({ autoQuoteUpgrades: v })} label="Preparar el presupuesto automáticamente cuando el cliente pide una ampliación" />
          </label>
          <label className="flex items-start justify-between gap-3 rounded-lg border border-line px-3 py-2.5">
            <span className="min-w-0">
              <span className="block text-sm">Confirmar por correo las solicitudes del formulario de la web</span>
              <span className="block text-xs text-subtle">
                Quien rellena el formulario recibe un correo que confirma que su solicitud ha llegado. Uno al día por dirección y 20 por hora como máximo.
              </span>
            </span>
            <Toggle checked={d.acuseSolicitudes} onChange={(v) => set({ acuseSolicitudes: v })} label="Confirmar por correo las solicitudes del formulario de la web" />
          </label>
          <Field label="Introducción por defecto">
            <textarea className="input min-h-20" value={d.defaultIntro} onChange={(e) => set({ defaultIntro: e.target.value })} />
          </Field>
          <Field label="Condiciones por defecto">
            <textarea className="input min-h-28" value={d.defaultTerms} onChange={(e) => set({ defaultTerms: e.target.value })} />
          </Field>
          <Field label="Condiciones de «Solo correo»" hint="Sustituyen a las anteriores en los presupuestos de correo sin web. Vacías, vuelve el texto de Legal.">
            <textarea className="input min-h-28" value={d.mailOnlyTerms} onChange={(e) => set({ mailOnlyTerms: e.target.value })} />
          </Field>
          <Field label="Condiciones de «Solo correo» con dominio nuevo" hint="Vacías, vuelve el texto de Legal.">
            <textarea className="input min-h-28" value={d.mailDomainTerms} onChange={(e) => set({ mailDomainTerms: e.target.value })} />
          </Field>
          <Field label="Condiciones de un dominio nuevo" hint="Para clientes que ya tienen la web o el correo y piden otro dominio. Vacías, vuelve el texto de Legal.">
            <textarea className="input min-h-28" value={d.domainTerms} onChange={(e) => set({ domainTerms: e.target.value })} />
          </Field>
          <div className="flex justify-end gap-2">
            {dirty && (
              <Button variant="ghost" onClick={() => setD(aDraft(q.data!))}>
                Descartar
              </Button>
            )}
            <Button onClick={() => guardar.mutate()} loading={guardar.isPending} success={saved && !dirty} disabled={!dirty || !valido}>
              Guardar
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

// ---------- Contrato de encargo y condiciones de dominios ----------

interface DocumentoLegal {
  id: 'encargo' | 'dominios';
  titulo: string;
  version: string;
  url: string;
  desde: number | null;
  avisada: { version: string; at: number } | null;
}

interface DocumentosLegalesDatos {
  documentos: DocumentoLegal[];
  configurado: boolean;
  web: { activo: boolean; enlazada: boolean; leidaAt: number | null; error: string | null };
}

/**
 * Lo que el cliente acepta al contratar, con la casilla del presupuesto o en el
 * Área de clientes. Sin versión y dirección no se puede aceptar ningún
 * presupuesto. El texto lo publica la web de Nubimio, y la versión se lee de ella.
 */
function DocumentosLegales() {
  const q = useQuery({ queryKey: ['legal-documentos'], queryFn: () => api.get<DocumentosLegalesDatos>('/legal/documentos') });
  const toast = useToast();
  const queryClient = useQueryClient();
  const automatico = useMutation({
    mutationFn: (activo: boolean) => api.put<DocumentosLegalesDatos>('/legal/web', { activo }),
    onSuccess: (r) => queryClient.setQueryData(['legal-documentos'], r),
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const web = q.data?.web;
  const docs = q.data?.documentos ?? [];
  return (
    <section id="documentos-legales" className="card scroll-mt-20">
      <div className="border-b border-line px-4 py-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <FileText size={15} className="text-acc-soft" aria-hidden /> Contrato de encargo y condiciones de dominios
        </h2>
        <p className="mt-0.5 text-xs leading-5 text-subtle">
          El cliente los acepta al aceptar un presupuesto, y se guardan la versión, la fecha y la IP. Sin una aceptación de cada uno no se activan el correo, la web ni el dominio de la cuenta.
        </p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar los documentos" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : q.isLoading ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <div className="flex flex-col gap-4 p-4">
          {!q.data?.configurado && (
            <p className="flex items-start gap-2 rounded-lg border border-line px-3 py-2.5 text-sm">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              Mientras falte la versión o la dirección de alguno, los clientes no pueden aceptar presupuestos.
            </p>
          )}
          {web && (
            <div className="flex flex-col gap-1.5">
              <Toggle checked={web.activo} disabled={automatico.isPending} onChange={(v) => automatico.mutate(v)} label="Leer la versión de la web" />
              <p className="text-xs leading-5 text-subtle">
                {!web.activo
                  ? 'Indica manualmente la versión. Debe coincidir con la publicada en la web.'
                  : web.leidaAt
                    ? `Última lectura: ${fecha(web.leidaAt)}. Las versiones nuevas se aplican automáticamente a las aceptaciones posteriores.`
                    : 'Lectura pendiente. Mientras tanto, es válida la versión indicada manualmente.'}
              </p>
              {web.activo && web.error && (
                <p className="flex items-start gap-2 text-xs leading-5">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" aria-hidden />
                  {web.error}.{web.enlazada ? ' Hasta que se lea bien, los clientes no pueden aceptar presupuestos.' : ''}
                </p>
              )}
            </div>
          )}
          {docs.map((d) => (
            <DocumentoLegalForm key={d.id} doc={d} />
          ))}
        </div>
      )}
    </section>
  );
}

function DocumentoLegalForm({ doc }: { doc: DocumentoLegal }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [version, setVersion] = useState(doc.version);
  const [url, setUrl] = useState(doc.url);
  const [avisando, setAvisando] = useState(false);
  const [cambios, setCambios] = useState('');
  const [desde, setDesde] = useState('');
  const [saved, flash] = useFlash();
  useEffect(() => {
    setVersion(doc.version);
    setUrl(doc.url);
  }, [doc.version, doc.url]);

  const errVersion = version.trim() === '' || /^[0-9A-Za-z][0-9A-Za-z.-]{0,39}$/.test(version.trim()) ? null : 'Letras, números, puntos y guiones';
  const errUrl = url.trim() === '' || /^https:\/\/[^\s@]+$/.test(url.trim()) ? null : 'Debe empezar por https://';
  const dirty = version.trim() !== doc.version || url.trim() !== doc.url;
  const valido = version.trim() !== '' && url.trim() !== '' && !errVersion && !errUrl;
  const refrescar = () => queryClient.invalidateQueries({ queryKey: ['legal-documentos'] });

  const guardar = useMutation({
    mutationFn: () => api.put<{ versionNueva: boolean }>(`/legal/documentos/${doc.id}`, { version: version.trim(), url: url.trim() }),
    onSuccess: (r) => {
      flash();
      toast(r.versionNueva && doc.version ? 'Versión nueva guardada. Avisa a los clientes con 30 días de antelación.' : 'Documento guardado', 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const avisar = useMutation({
    mutationFn: () => api.post<{ enviados: number; fallidos: { id: string; nombre: string }[] }>(`/legal/documentos/${doc.id}/avisar`, { cambios: cambios.trim(), desde }),
    onSuccess: (r) => {
      setAvisando(false);
      setCambios('');
      const sinEnviar = r.fallidos.length ? ` No se ha podido avisar a: ${r.fallidos.map((f) => f.nombre).join(', ')}.` : '';
      toast(`Aviso enviado a ${r.enviados} ${r.enviados === 1 ? 'cliente' : 'clientes'}.${sinEnviar}`, r.fallidos.length ? 'err' : 'ok');
      refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const puedeAvisar = !!doc.version && doc.avisada?.version !== doc.version && !!doc.desde && doc.id === 'encargo';
  return (
    <div className="rounded-lg border border-line p-3">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">{doc.titulo}</h3>
        <span className="text-xs text-subtle">
          {doc.desde ? `Versión ${doc.version} desde el ${fecha(doc.desde)}` : 'Sin configurar'}
          {doc.avisada ? ` · Aviso de la versión ${doc.avisada.version} enviado el ${fecha(doc.avisada.at)}` : ''}
        </span>
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
        <Field label="Versión" error={errVersion}>
          <input className="input" value={version} onChange={(e) => setVersion(e.target.value)} aria-invalid={!!errVersion} />
        </Field>
        <Field label="Dirección del texto" error={errUrl} hint="La página de la web donde el cliente lo lee">
          <input className="input" type="url" autoCapitalize="none" value={url} onChange={(e) => setUrl(e.target.value)} aria-invalid={!!errUrl} />
        </Field>
      </div>
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        {puedeAvisar && (
          <Button variant="ghost" onClick={() => setAvisando(true)}>
            <Send size={13} /> Avisar a los clientes
          </Button>
        )}
        <Button onClick={() => guardar.mutate()} loading={guardar.isPending} success={saved && !dirty} disabled={!dirty || !valido}>
          Guardar
        </Button>
      </div>
      <Modal open={avisando} onClose={() => setAvisando(false)} title={`Avisar del cambio en «${doc.titulo}»`}>
        <div className="flex flex-col gap-3">
          <p className="text-sm text-subtle">
            Se envía un correo a cada cliente que aceptó una versión anterior, con la dirección del texto nuevo. El cambio se aplica dentro de 30 días como mínimo, y el cliente puede oponerse hasta esa fecha. Solo se avisa una vez por versión.
          </p>
          <Field label="Cambios">
            <textarea className="input min-h-24" value={cambios} onChange={(e) => setCambios(e.target.value)} />
          </Field>
          <Field label="Se aplica desde">
            <input className="input tnum" type="date" value={desde} onChange={(e) => setDesde(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setAvisando(false)}>
              Cancelar
            </Button>
            <Button onClick={() => avisar.mutate()} loading={avisar.isPending} disabled={cambios.trim().length < 10 || !desde}>
              Enviar el aviso
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// ---------- Correo de prueba ----------

function CorreoPrueba({ smtp }: { smtp: boolean | null }) {
  const [resultado, setResultado] = useState<{ ok: boolean; texto: string } | null>(null);
  const probar = useMutation({
    mutationFn: () => api.post<{ ok?: boolean; to?: string; error?: string }>('/portal-admin/test-email'),
    onSuccess: (r) =>
      setResultado(
        r?.ok === false
          ? { ok: false, texto: r.error ?? 'No se ha podido enviar el correo de prueba.' }
          : { ok: true, texto: r?.to ? `Correo de prueba enviado a ${r.to}.` : 'Correo de prueba enviado.' },
      ),
    onError: (err: Error) => setResultado({ ok: false, texto: err.message }),
  });
  return (
    <section className="card p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <Mail size={15} className="text-info" aria-hidden /> Correo de prueba
          </h2>
          <p className="mt-0.5 text-xs text-subtle">
            {smtp === false
              ? 'No hay servidor de correo configurado. Configúralo en Contabilidad → Correo saliente.'
              : 'Envía un correo con la plantilla de marca al correo de avisos para comprobar cómo lo verá el cliente.'}
          </p>
        </div>
        <Button variant="secondary" onClick={() => probar.mutate()} loading={probar.isPending} disabled={smtp === false} className="shrink-0">
          <Send size={14} /> Enviar correo de prueba
        </Button>
      </div>
      {resultado && (
        <p role="status" className={cx('mt-3 text-sm', resultado.ok ? 'text-ok' : 'text-err')}>
          {resultado.texto}
        </p>
      )}
    </section>
  );
}
