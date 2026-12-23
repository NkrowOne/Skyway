import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertTriangle, BellRing, ChevronDown, Cloud, CloudUpload, Globe, HardDrive, KeyRound, Mail, Network, ScrollText, Star, Trash2 } from 'lucide-react';
import { api } from '../api';
import AislamientoRed from '../components/AislamientoRed';
import CopiasPanel from '../components/ajustes/CopiasPanel';
import CuentasGithub from '../components/ajustes/CuentasGithub';
import { PESTANAS_AJUSTES } from '../components/ajustes/pestanas';
import { PanelPestana, usePestana } from '../components/ajustes/Pestanas';
import { ErrPill, OkPill, SettingsSection } from '../components/ajustes/Seccion';
import Sistema from '../components/ajustes/Sistema';
import RegistrosContenedores from '../components/RegistrosContenedores';
import ClavesAgentes from '../components/ClavesAgentes';
import CloudflareSettings from '../components/CloudflareSettings';
import ResenasGoogleSettings from '../components/ResenasGoogleSettings';
import DominiosSettings from '../components/DominiosSettings';
import CopiasExternas from '../components/CopiasExternas';
import GithubAppPanel from '../components/GithubAppPanel';
import CorreoSaliente from '../components/CorreoSaliente';
import MailwaySettings from '../components/MailwaySettings';
import OrphanData from '../components/OrphanData';
import { useAncla } from '../components/useAncla';
import { useGithubReturnNotice } from '../components/useGithubReturn';
import { ModuleLogo } from '../components/ModuleIcon';
import { Button, ErrorState, Field, PageHeader, Skeleton, Tabs, useFlash, useToast } from '../components/ui';
import type { Conexion } from '../conexiones';
import { cx } from '../utils';

interface Settings {
  rootDomain: string | null;
  letsencryptEmail: string | null;
  serverIp: string | null;
  serverIpv6: string | null;
  hasGithubToken: boolean;
  hasTelegramToken: boolean;
  hasGithubIssuesToken: boolean;
  alertCpuPercent: string | null;
  alertMemPercent: string | null;
  alertSustainMinutes: string | null;
  alertWebhookUrl: string | null;
  alertDiscordUrl: string | null;
  alertTelegramChat: string | null;
  alertGithubRepo: string | null;
}

/** Correo con el que Traefik se registra en Let's Encrypt (del .env del servidor). */
interface TraefikAcme {
  status: 'ok' | 'missing' | 'invalid' | 'unknown';
  email: string | null;
}

/**
 * El correo del panel solo activa las etiquetas HTTPS: los certificados los pide
 * Traefik con el de su .env. Si ese es de ejemplo, Let's Encrypt no emite nada y
 * Skyway deja de redirigir a HTTPS mientras tanto: hay que decirlo aquí, que es
 * donde se cree haber activado TLS. Vacío no impide nada (la cuenta se registra
 * sin contacto), así que solo se informa.
 */
function AvisoAcme({ acme, activado }: { acme?: TraefikAcme; activado: boolean }) {
  if (!acme) return null;
  if (acme.status === 'invalid') {
    return (
      <div className={cx('rounded-lg border px-3 py-2.5 text-xs text-sub', activado ? 'border-err/35 bg-err/[.06]' : 'border-warn/35 bg-warn/[.06]')}>
        <p className={cx('font-semibold', activado ? 'text-err' : 'text-warn')}>
          {activado ? 'TLS bloqueado: Traefik no puede obtener certificados' : 'Traefik no tiene un correo válido para Let\'s Encrypt'}
        </p>
        <p className="mt-1 leading-relaxed">
          Traefik se inició con <span className="font-mono">{acme.email}</span>, que Let's Encrypt rechaza.{' '}
          {activado ? 'Mientras tanto, los dominios se sirven por HTTP, sin redirección a HTTPS. ' : ''}Define un correo real en{' '}
          <span className="font-mono">LETSENCRYPT_EMAIL</span> en el <span className="font-mono">.env</span> del servidor (o déjalo
          vacío), ejecuta <span className="font-mono">docker compose up -d traefik</span> y vuelve a desplegar los servicios con dominio.
        </p>
      </div>
    );
  }
  if (acme.status === 'missing') {
    return (
      <p className="text-xs text-subtle">
        Traefik se registra en Let's Encrypt sin correo de contacto: los certificados se emiten igual. Para indicar uno, define{' '}
        <span className="font-mono">LETSENCRYPT_EMAIL</span> en el <span className="font-mono">.env</span> del servidor y ejecuta{' '}
        <span className="font-mono">docker compose up -d traefik</span>.
      </p>
    );
  }
  if (acme.status === 'ok' && acme.email) {
    return (
      <p className="text-xs text-subtle">
        Traefik se registra en Let's Encrypt como <span className="font-mono">{acme.email}</span>.
      </p>
    );
  }
  return null;
}

/** Pestañas con alguna sección que se guarda con la barra de abajo. */
const CON_BARRA = new Set(['dominios', 'correo', 'claves']);

export default function SettingsPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  // Vuelta de github.com tras crear la App o instalarla: se avisa y se limpia la URL.
  useGithubReturnNotice();
  const [pestana, abrir] = usePestana(PESTANAS_AJUSTES);
  useAncla();
  const [rootDomain, setRootDomain] = useState('');
  const [letsencryptEmail, setLetsencryptEmail] = useState('');
  const [serverIp, setServerIp] = useState('');
  const [serverIpv6, setServerIpv6] = useState('');
  const [githubToken, setGithubToken] = useState('');
  const [cpuPct, setCpuPct] = useState('');
  const [memPct, setMemPct] = useState('');
  const [sustainMin, setSustainMin] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [discordUrl, setDiscordUrl] = useState('');
  const [telegramToken, setTelegramToken] = useState('');
  const [telegramChat, setTelegramChat] = useState('');
  const [githubRepo, setGithubRepo] = useState('');
  const [githubIssuesToken, setGithubIssuesToken] = useState('');
  const [testing, setTesting] = useState(false);
  const [githubTesting, setGithubTesting] = useState(false);
  const [githubTest, setGithubTest] = useState<
    | { ok: true; login: string; name: string | null; scopes: string[]; tokenType: string }
    | { ok: false; message: string }
    | null
  >(null);

  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.get<{ settings: Settings; traefikAcme?: TraefikAcme }>('/settings'),
  });

  const serverIpInfo = useQuery({
    queryKey: ['serverIp'],
    queryFn: () => api.get<{ ip: string | null; source: string | null }>('/domains/server-ip'),
    staleTime: 300_000,
  });

  /*
   * Cada campo se rellena solo cuando SU valor en el servidor cambia. Antes
   * cualquier recarga de ajustes (la propia al guardar, o la del editor de
   * dominios) pisaba los nueve campos a la vez, incluido lo que se estuviera
   * escribiendo en otro.
   */
  const prevServerRef = useRef<Settings | null>(null);
  useEffect(() => {
    if (!settings.data) return;
    const s = settings.data.settings;
    const prev = prevServerRef.current;
    const sync = (key: Exclude<keyof Settings, 'hasGithubToken' | 'hasTelegramToken' | 'hasGithubIssuesToken'>, set: (v: string) => void) => {
      if (!prev || prev[key] !== s[key]) set(s[key] || '');
    };
    sync('rootDomain', setRootDomain);
    sync('letsencryptEmail', setLetsencryptEmail);
    sync('serverIp', setServerIp);
    sync('serverIpv6', setServerIpv6);
    sync('alertCpuPercent', setCpuPct);
    sync('alertMemPercent', setMemPct);
    sync('alertSustainMinutes', setSustainMin);
    sync('alertWebhookUrl', setWebhookUrl);
    sync('alertDiscordUrl', setDiscordUrl);
    sync('alertTelegramChat', setTelegramChat);
    sync('alertGithubRepo', setGithubRepo);
    prevServerRef.current = s;
  }, [settings.data]);

  const [saved, flashSaved] = useFlash();
  const save = useMutation({
    mutationFn: () =>
      api.put('/settings', {
        rootDomain,
        letsencryptEmail,
        serverIp,
        serverIpv6,
        alertCpuPercent: cpuPct,
        alertMemPercent: memPct,
        alertSustainMinutes: sustainMin,
        alertWebhookUrl: webhookUrl,
        alertDiscordUrl: discordUrl,
        alertTelegramChat: telegramChat,
        alertGithubRepo: githubRepo,
        ...(githubIssuesToken ? { alertGithubIssuesToken: githubIssuesToken } : {}),
        ...(githubToken ? { githubToken } : {}),
        ...(telegramToken ? { alertTelegramToken: telegramToken } : {}),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['settings'] });
      queryClient.invalidateQueries({ queryKey: ['conexiones'] });
      setGithubToken('');
      setTelegramToken('');
      setGithubIssuesToken('');
      flashSaved();
      toast('Ajustes guardados', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Igual que en el panel de servicio: el botón de guardar solo se activa si hay
  // cambios de verdad (incluye escribir un token nuevo, que es opaco). Se calcula
  // por sección para marcar en su cabecera cuál es la que espera al botón.
  const pending = useMemo(() => {
    const s = settings.data?.settings;
    if (!s) return { domains: false, github: false, alerts: false };
    return {
      domains:
        rootDomain !== (s.rootDomain || '') ||
        letsencryptEmail !== (s.letsencryptEmail || '') ||
        serverIp !== (s.serverIp || '') ||
        serverIpv6 !== (s.serverIpv6 || ''),
      github: !!githubToken,
      alerts:
        !!telegramToken ||
        !!githubIssuesToken ||
        githubRepo !== (s.alertGithubRepo || '') ||
        cpuPct !== (s.alertCpuPercent || '') ||
        memPct !== (s.alertMemPercent || '') ||
        sustainMin !== (s.alertSustainMinutes || '') ||
        webhookUrl !== (s.alertWebhookUrl || '') ||
        discordUrl !== (s.alertDiscordUrl || '') ||
        telegramChat !== (s.alertTelegramChat || ''),
    };
  }, [settings.data, githubToken, telegramToken, githubIssuesToken, githubRepo, rootDomain, letsencryptEmail, serverIp, serverIpv6, cpuPct, memPct, sustainMin, webhookUrl, discordUrl, telegramChat]);
  const dirty = pending.domains || pending.github || pending.alerts;

  const discardSettings = () => {
    const s = settings.data?.settings;
    if (!s) return;
    setRootDomain(s.rootDomain || '');
    setLetsencryptEmail(s.letsencryptEmail || '');
    setServerIp(s.serverIp || '');
    setServerIpv6(s.serverIpv6 || '');
    setCpuPct(s.alertCpuPercent || '');
    setMemPct(s.alertMemPercent || '');
    setSustainMin(s.alertSustainMinutes || '');
    setWebhookUrl(s.alertWebhookUrl || '');
    setDiscordUrl(s.alertDiscordUrl || '');
    setTelegramChat(s.alertTelegramChat || '');
    setGithubRepo(s.alertGithubRepo || '');
    setGithubToken('');
    setTelegramToken('');
    setGithubIssuesToken('');
  };

  // Guardado no es lo mismo que válido: si funciona, lo sabe «Conexiones». Sin la App, su fila es la de GitHub.
  const conexiones = useQuery({ queryKey: ['conexiones'], queryFn: () => api.get<{ conexiones: Conexion[] }>('/conexiones') });
  const delToken = conexiones.data?.conexiones.find((c) => c.id === 'github_token') ?? conexiones.data?.conexiones.find((c) => c.id === 'github');
  const falloDelToken = settings.data?.settings.hasGithubToken && delToken?.estado === 'error' ? delToken.detalle : null;

  const removeGithub = useMutation({
    mutationFn: () => api.del('/settings/github'),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['settings'] });
      queryClient.invalidateQueries({ queryKey: ['conexiones'] });
      setGithubToken('');
      setGithubTest(null);
      toast('Token de GitHub eliminado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const testGithub = async () => {
    setGithubTesting(true);
    setGithubTest(null);
    try {
      const res = await api.post<{ login: string; name: string | null; scopes: string[]; tokenType: string }>(
        '/settings/github/test',
        githubToken.trim() ? { token: githubToken.trim() } : {},
      );
      setGithubTest({ ok: true, ...res });
    } catch (err) {
      setGithubTest({ ok: false, message: (err as Error).message });
    } finally {
      setGithubTesting(false);
    }
  };

  const testChannels = async () => {
    setTesting(true);
    try {
      const res = await api.post<{ ok: boolean; channels: string[]; failures: string[] }>('/settings/alerts/test');
      if (res.failures.length > 0) toast(`Error en: ${res.failures.join(', ')}. Revisa la configuración.`, 'err');
      else toast(`Notificación enviada a: ${res.channels.join(', ')}`, 'ok');
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setTesting(false);
    }
  };

  /*
   * El formulario solo existe con los ajustes cargados. Si la consulta falla y
   * se pintara igual, saldría vacío y «Guardar» machacaría la configuración
   * real con campos en blanco.
   */
  const settingsReady = !!settings.data;
  const sinAjustes = settings.isLoading ? (
    <Skeleton className="h-52 w-full rounded-xl" />
  ) : (
    <div className="card">
      <ErrorState title="No se han podido cargar los ajustes" error={settings.error} onRetry={() => settings.refetch()} retrying={settings.isFetching} />
    </div>
  );

  return (
    <div className="mx-auto flex max-w-[780px] flex-col px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        title="Ajustes"
        actions={
          <Link to="/connections" className="tap text-sm font-medium text-acc-soft hover:underline">
            Estado de las conexiones
          </Link>
        }
        className="mb-5"
      />
      <Tabs enPagina tabs={[...PESTANAS_AJUSTES]} active={pestana} onChange={abrir} className="mb-6" />

      <PanelPestana activa={pestana === 'dominios'}>
        {settingsReady ? (
          <SettingsSection
            id="dominios-tls"
            icon={<Globe size={15} />}
            iconClass="text-info"
            title="Dominios y TLS"
            description="Subdominios por servicio y certificados automáticos"
            pending={pending.domains}
          >
            <div className="flex flex-col gap-3.5">
              <Field
                label="Dominio raíz"
                hint={
                  <>
                    Requiere un registro A comodín <span className="font-mono">*.tudominio</span> apuntando a la IP del servidor.
                  </>
                }
              >
                <input className="input" placeholder="apps.midominio.com" value={rootDomain} onChange={(e) => setRootDomain(e.target.value)} />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field
                  label="Correo electrónico para Let's Encrypt"
                  hint="Activa HTTPS en los dominios."
                >
                  <input
                    className="input"
                    type="email"
                    placeholder="usuario@dominio.com"
                    value={letsencryptEmail}
                    onChange={(e) => setLetsencryptEmail(e.target.value)}
                  />
                </Field>
                <Field
                  label={
                    <>
                      IP pública del servidor {serverIpInfo.data?.ip && !serverIp && <OkPill label="autodetectada" />}
                    </>
                  }
                  hint={
                    serverIpInfo.data?.ip
                      ? `Detectada: ${serverIpInfo.data.ip}. Indícala solo si es incorrecta; se utiliza para verificar los DNS.`
                      : 'No se ha podido detectar automáticamente. Indícala para verificar los DNS de tus dominios.'
                  }
                >
                  <input
                    className="input font-mono text-xs"
                    placeholder={serverIpInfo.data?.ip ?? '203.0.113.10'}
                    value={serverIp}
                    onChange={(e) => setServerIp(e.target.value)}
                  />
                </Field>
                <Field
                  label="IPv6 pública del servidor (opcional)"
                  hint="Solo si Traefik la atiende. Sin ella, un registro AAAA se considera del hosting anterior."
                >
                  <input
                    className="input font-mono text-xs"
                    placeholder="2001:db8::10"
                    value={serverIpv6}
                    onChange={(e) => setServerIpv6(e.target.value)}
                  />
                </Field>
              </div>
              <AvisoAcme acme={settings.data?.traefikAcme} activado={!!settings.data?.settings.letsencryptEmail} />
            </div>
          </SettingsSection>
        ) : (
          sinAjustes
        )}

        <SettingsSection
          id="cloudflare"
          icon={<Cloud size={15} />}
          iconClass="text-warn"
          title="Cloudflare (DNS automático)"
          description="Configuración automática del DNS de los dominios nuevos, sin modificar los registros existentes."
        >
          <CloudflareSettings />
        </SettingsSection>

        <SettingsSection
          id="dominios"
          icon={<Globe size={15} />}
          iconClass="text-acc-soft"
          title="Compra de dominios"
          description="Compra de los dominios ya pagados, a nombre del cliente: los .com en Cloudflare y los .es en Dondominio."
        >
          <DominiosSettings />
        </SettingsSection>
      </PanelPestana>

      <PanelPestana activa={pestana === 'correo'}>
        <SettingsSection
          id="mailway"
          icon={<Mail size={15} />}
          iconClass="text-acc-soft"
          title="Correo (Mailway)"
          description="Dominios y buzones de los clientes."
        >
          <MailwaySettings />
        </SettingsSection>

        <SettingsSection
          id="correo"
          icon={<Mail size={15} />}
          iconClass="text-acc-soft"
          title="Correo saliente"
          description="Envío de los presupuestos, las facturas, los accesos y los avisos a los clientes."
        >
          <CorreoSaliente />
        </SettingsSection>

        {settingsReady ? (
          <SettingsSection
            id="avisos"
            icon={<BellRing size={15} />}
            iconClass="text-warn"
            title="Canal de avisos"
            description="Avisos fuera del panel: caídas, reinicios y consumo alto."
            pending={pending.alerts}
          >
            {/* Tres columnas a 360px dejaban los campos en ~90px, sin sitio para el rótulo. */}
            <div className="mb-3.5 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field label="Umbral CPU (%)" hint="Por defecto, 90">
                <input className="input tnum" type="number" min={10} max={100} placeholder="90" value={cpuPct} onChange={(e) => setCpuPct(e.target.value)} />
              </Field>
              <Field label="Umbral RAM (%)" hint="Por defecto, 90">
                <input className="input tnum" type="number" min={10} max={100} placeholder="90" value={memPct} onChange={(e) => setMemPct(e.target.value)} />
              </Field>
              <Field label="Sostenido (min)" hint="Por defecto, 5">
                <input className="input tnum" type="number" min={1} max={120} placeholder="5" value={sustainMin} onChange={(e) => setSustainMin(e.target.value)} />
              </Field>
            </div>
            {/* Discord y Telegram primero: son los destinos que casi todo el mundo usa.
                El webhook genérico queda plegado para no ocupar el sitio de los otros dos. */}
            <div className="flex flex-col gap-3">
              <Field label="Webhook de Discord" hint="Canal → Ajustes → Integraciones → Webhooks">
                <input
                  className="input font-mono text-xs"
                  placeholder="https://discord.com/api/webhooks/…"
                  value={discordUrl}
                  onChange={(e) => setDiscordUrl(e.target.value)}
                />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field
                  label={<>Token del bot de Telegram {settings.data?.settings.hasTelegramToken && <OkPill label="configurado" />}</>}
                  hint={settings.data?.settings.hasTelegramToken ? undefined : 'Crea un bot con @BotFather'}
                >
                  <input
                    className="input font-mono text-xs"
                    type="password"
                    placeholder={settings.data?.settings.hasTelegramToken ? '••••••••  (escribe para reemplazar)' : '123456:ABC…'}
                    value={telegramToken}
                    onChange={(e) => setTelegramToken(e.target.value)}
                  />
                </Field>
                <Field label="Chat ID de Telegram" hint="Tu ID o el de un grupo (@userinfobot)">
                  <input
                    className="input font-mono text-xs"
                    placeholder="-100123456789"
                    value={telegramChat}
                    onChange={(e) => setTelegramChat(e.target.value)}
                  />
                </Field>
              </div>
              {/* Encargos a Programación: cada aviso crítico o de atención abre una
                  incidencia con su arreglo propuesto. Plegado si no está configurado. */}
              <details className="group animate-details" open={!!githubRepo}>
                <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-sub hover:text-txt">
                  <ChevronDown size={12} className="shrink-0 transition-transform duration-200 ease-out group-open:rotate-180" />
                  Incidencias de GitHub
                </summary>
                <div className="details-body mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="Repositorio privado" hint="Cada aviso abre una incidencia.">
                    <input className="input font-mono text-xs" placeholder="propietario/repositorio" value={githubRepo} onChange={(e) => setGithubRepo(e.target.value)} />
                  </Field>
                  <Field
                    label={<>Clave de GitHub {settings.data?.settings.hasGithubIssuesToken && <OkPill label="configurada" />}</>}
                    hint={settings.data?.settings.hasGithubIssuesToken ? undefined : 'De grano fino, solo para ese repositorio, con Issues de lectura y escritura y con caducidad'}
                  >
                    <input
                      className="input font-mono text-xs"
                      type="password"
                      placeholder={settings.data?.settings.hasGithubIssuesToken ? '••••••••  (escribe para reemplazar)' : 'github_pat_…'}
                      value={githubIssuesToken}
                      onChange={(e) => setGithubIssuesToken(e.target.value)}
                    />
                  </Field>
                </div>
              </details>
              {/* Abierto si ya hay uno configurado: plegar un campo con valor lo escondería. */}
              <details className="group animate-details" open={!!webhookUrl}>
                <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-sub hover:text-txt">
                  <ChevronDown size={12} className="shrink-0 transition-transform duration-200 ease-out group-open:rotate-180" />
                  Otro destino (webhook JSON)
                </summary>
                <div className="details-body mt-2">
                  <Field label="URL del webhook (POST JSON)" hint="Para n8n, Zapier o un endpoint propio">
                    <input className="input font-mono text-xs" placeholder="https://…" value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} />
                  </Field>
                </div>
              </details>
            </div>
            <div className="mt-3.5 flex justify-end">
              <Button variant="secondary" size="sm" onClick={testChannels} loading={testing}>
                Enviar notificación de prueba
              </Button>
            </div>
          </SettingsSection>
        ) : (
          sinAjustes
        )}
      </PanelPestana>

      <PanelPestana activa={pestana === 'claves'}>
        <SettingsSection
          id="github"
          icon={<ModuleLogo kind="github" size={15} />}
          iconClass="text-txt"
          title="GitHub"
          description="Método recomendado: se instala una vez por cuenta y no caduca."
        >
          <GithubAppPanel />
        </SettingsSection>

        <SettingsSection
          id="github-clientes"
          icon={<ModuleLogo kind="github" size={15} />}
          iconClass="text-txt"
          title="Cuentas de GitHub de los clientes"
          description="Conectadas por los clientes a sus proyectos. Sus servicios las utilizan en lugar del token global."
        >
          <CuentasGithub />
        </SettingsSection>

        {settingsReady ? (
          <SettingsSection
            id="github-token"
            icon={<KeyRound size={15} />}
            iconClass="text-subtle"
            title="Token global de GitHub"
            description={
              <>
                Alternativa a la App: un token personal con permiso <span className="font-mono">repo</span>. Caduca.
              </>
            }
            aside={settings.data?.settings.hasGithubToken ? falloDelToken ? <ErrPill label="Con error" /> : <OkPill label="Conectado" /> : undefined}
            pending={pending.github}
          >
            <Field label="Token de GitHub" hint={falloDelToken ? <span className="text-err">{falloDelToken}</span> : 'Lo utilizan los servicios sin conexión propia.'}>
              <input
                className="input font-mono text-xs"
                type="password"
                placeholder={settings.data?.settings.hasGithubToken ? '••••••••••••  (escribe para reemplazar)' : 'ghp_… o github_pat_…'}
                value={githubToken}
                onChange={(e) => {
                  setGithubToken(e.target.value);
                  setGithubTest(null);
                }}
              />
            </Field>

            {githubTest && (
              <div
                className={cx(
                  'mt-3 rounded-lg border px-3 py-2 text-xs',
                  githubTest.ok ? 'border-ok/30 bg-ok/[.08] text-ok' : 'border-err/30 bg-err/[.08] text-err',
                )}
              >
                {githubTest.ok ? (
                  <>
                    Conectado como <span className="font-semibold">@{githubTest.login}</span>
                    {githubTest.name ? ` (${githubTest.name})` : ''} ·{' '}
                    {githubTest.tokenType === 'fine-grained'
                      ? 'token fine-grained'
                      : githubTest.scopes.length
                        ? `permisos: ${githubTest.scopes.join(', ')}`
                        : 'sin scopes clásicos'}
                    {githubTest.tokenType === 'classic' && !githubTest.scopes.includes('repo') && (
                      <span className="mt-1 flex items-start gap-1 text-warn">
                        <AlertTriangle size={12} className="mt-0.5 shrink-0" /> Falta el permiso «repo»: no será posible clonar repositorios privados.
                      </span>
                    )}
                  </>
                ) : (
                  githubTest.message
                )}
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={testGithub}
                loading={githubTesting}
                title="Valida el token indicado o, si el campo está vacío, el guardado"
              >
                Probar conexión
              </Button>
              {settings.data?.settings.hasGithubToken && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => removeGithub.mutate()}
                  loading={removeGithub.isPending}
                  className="text-err hover:bg-err/[.1]"
                >
                  <Trash2 size={13} /> Eliminar token
                </Button>
              )}
            </div>
          </SettingsSection>
        ) : (
          sinAjustes
        )}

        <SettingsSection
          id="resenas-google"
          icon={<Star size={15} />}
          iconClass="text-warn"
          title="Reseñas de Google"
          description="Clave de Google Maps de cada web que muestra sus reseñas."
        >
          <ResenasGoogleSettings />
        </SettingsSection>

        <SettingsSection
          id="agentes"
          icon={<KeyRound size={15} />}
          iconClass="text-acc-soft"
          title="Clave de los agentes"
          description="Acceso de los agentes de IA que operan la plataforma. No abre bases de datos, archivos, variables, documentos ni mensajes, y de un cliente solo muestra códigos, estados, fechas e importes."
        >
          <ClavesAgentes />
        </SettingsSection>
      </PanelPestana>

      <PanelPestana activa={pestana === 'copias'}>
        <CopiasPanel />

        {/* Al lado de la copia del panel, que solo cubre skyway.db y vive en el
            mismo disco: estas salen del servidor y lo cubren todo. */}
        <SettingsSection
          id="copias-externas"
          icon={<CloudUpload size={15} />}
          iconClass="text-info"
          title="Copias externas"
          description="Copia cifrada de Skyway, de los proyectos y de Mailway, cada noche y fuera del servidor."
        >
          <CopiasExternas />
        </SettingsSection>
      </PanelPestana>

      <PanelPestana activa={pestana === 'servidor'}>
        <Sistema />

        <SettingsSection
          id="aislamiento-red"
          icon={<Network size={15} />}
          iconClass="text-acc-soft"
          title="Aislamiento de red"
          description={
            <>
              Cada proyecto usa su propia red: sus contenedores no alcanzan los de otro proyecto, el panel ni Mailway.
            </>
          }
        >
          <AislamientoRed />
        </SettingsSection>

        <SettingsSection
          id="registros-contenedores"
          icon={<ScrollText size={15} />}
          iconClass="text-acc-soft"
          title="Registros de los contenedores"
          description={
            <>
              Plazo de los registros de las webs y del panel, que llevan la IP de las visitas. Los de Mailway no se modifican:
              la ley obliga a guardarlos 12 meses.
            </>
          }
        >
          <RegistrosContenedores />
        </SettingsSection>

        <SettingsSection
          id="datos-sin-proyecto"
          icon={<HardDrive size={15} />}
          iconClass="text-err"
          title="Datos sin proyecto"
          description={
            <>
              Volúmenes y copias que dejaron proyectos o servicios ya eliminados. No los elimines si vas a restaurar una copia
              del panel que los incluya.
            </>
          }
        >
          <OrphanData />
        </SettingsSection>
      </PanelPestana>

      {/* Barra de guardado, solo donde hay algo que guardar con ella: las demás secciones tienen su propio botón. Con cambios
          pendientes sale en todas las pestañas.
          El relleno inferior suma el safe-area a mano: `.safe-b` pisaba el `py-3` y
          en iPhone la barra quedaba pegada al gesto del sistema. Los márgenes negativos
          son los del contenedor: la barra ocupa el ancho entero y, al llegar al final,
          no deja un vacío debajo. */}
      {settingsReady && (dirty || CON_BARRA.has(pestana)) && (
        <div className="sticky bottom-0 -mx-4 -mb-7 mt-6 flex items-center justify-between gap-2.5 border-t border-line bg-bg/90 px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] backdrop-blur-lg sm:-mx-6 sm:-mb-10 sm:px-6">
          {dirty ? (
            <span className="flex items-center gap-1.5 text-xs text-warn">
              <span className="pulse-soft h-1.5 w-1.5 rounded-full bg-current" />
              Cambios sin guardar · se aplican al guardar
            </span>
          ) : (
            <span className="text-xs text-subtle">Sin cambios</span>
          )}
          <div className="flex items-center gap-2">
            {dirty && (
              <Button variant="ghost" size="sm" onClick={discardSettings}>
                Descartar
              </Button>
            )}
            <Button
              variant={dirty ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => save.mutate()}
              loading={save.isPending}
              disabled={!dirty}
              success={saved && !dirty}
            >
              Guardar ajustes
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
