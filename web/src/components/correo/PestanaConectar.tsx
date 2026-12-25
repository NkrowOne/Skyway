import { ReactNode, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Ban, ChevronDown, Inbox, KeyRound, Plug, Rocket } from 'lucide-react';
import { api } from '../../api';
import { actualizaUsuarioAlConectar, desplegarPorDefecto, tieneCredencialVigente } from '../../correo';
import { Deployment, ProjectMailView, Service } from '../../types';
import { avisoRenovacion } from '../../renovacion';
import { cx, fmtDateTime } from '../../utils';
import { Button, Chip, CopyButton, EmptyState, Field, Segmented, useToast } from '../ui';
import { CredentialToRevoke, mailKey } from './comun';

/** Pestaña para conectar los servicios con el correo, por SMTP o por la API de envío. */

/** Borde y fondo del aviso de la renovación automática de una contraseña de aplicación, según cómo haya ido. */
const RENEWAL_TONE: Record<'ok' | 'warn' | 'err', string> = {
  ok: 'border-ok/30 bg-ok/[.06]',
  warn: 'border-warn/30 bg-warn/[.07]',
  err: 'border-err/30 bg-err/[.07]',
};

/** Nombre de variable, ruta o cabecera dentro de un texto de ayuda. */
function Mono({ children }: { children: ReactNode }) {
  return <span className="break-all font-mono text-txt">{children}</span>;
}

/** Nombres de las variables de la API en el servicio: los que espera, o los de siempre. */
interface NombresApi {
  url: string;
  key: string;
}

const MODE_HELP: Record<'smtp' | 'api', { title: string; vars: string[] }> = {
  smtp: { title: 'SMTP', vars: ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] },
  api: { title: 'API de envío', vars: ['MAILWAY_API_URL', 'MAILWAY_API_KEY', 'MAIL_FROM'] },
};

/**
 * Qué crea cada modo y qué permite. La contraseña de aplicación abre también
 * el buzón por IMAP, y la clave de la API solo envía desde él: para un bot o
 * un worker que solo envía, la API es lo prudente. La URL de la API es la
 * dirección base de Mailway (la de su panel), no la del envío: sin decirlo,
 * quien programa el servicio hace POST a la base y recibe un 404. Las
 * variables se nombran como las espera el servicio (`roleNames` de la vista
 * previa): un `skyway.json` puede llamarlas de otra forma.
 */
function AyudaModo({ mode, nombres }: { mode: 'smtp' | 'api'; nombres: NombresApi }) {
  if (mode === 'smtp') {
    return (
      <>
        Se crea una contraseña de aplicación propia para el servicio (la contraseña del buzón no cambia). Compatible con cualquier
        biblioteca de correo: Nodemailer, PHPMailer, Django, Laravel, Rails… La contraseña de aplicación también permite leer el
        buzón por IMAP. Para un bot o un worker que solo envía, es preferible la API de envío.
      </>
    );
  }
  return (
    <>
      Se crea una clave de la API de envío de Mailway con el buzón como remitente: solo permite enviar desde ese buzón, con los
      límites del plan y un registro por clave. <Mono>{nombres.url}</Mono> es la dirección base de Mailway: para enviar, haz POST a{' '}
      <Mono>{`{${nombres.url}}/v1/send`}</Mono> con la cabecera <Mono>{`Authorization: Bearer {${nombres.key}}`}</Mono> y un JSON con{' '}
      <Mono>to</Mono>, <Mono>subject</Mono> y <Mono>text</Mono> o <Mono>html</Mono>. Con la cabecera <Mono>Idempotency-Key</Mono>,
      un reintento no envía el mensaje dos veces.
    </>
  );
}

/** Ejemplo de envío por la API, con las variables que Skyway escribe en el servicio. */
function ejemploApi(nombres: NombresApi): string {
  return [
    `curl -X POST "$${nombres.url}/v1/send" \\`,
    `  -H "Authorization: Bearer $${nombres.key}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '{"to": "cliente@example.com", "subject": "Pedido confirmado", "text": "Tu pedido está en camino."}'`,
  ].join('\n');
}

export function ConnectTab({
  projectId,
  blocked,
  view,
  services,
  onClose,
  onGoMailboxes,
  onRevoke,
}: {
  projectId: string;
  blocked: boolean;
  view: ProjectMailView;
  services: Service[];
  onClose: () => void;
  onGoMailboxes: () => void;
  onRevoke: (c: CredentialToRevoke) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const deployables = useMemo(() => services.filter((s) => s.type !== 'database'), [services]);
  const mailboxes = view.summary?.mailboxes ?? [];
  const [serviceId, setServiceId] = useState(deployables[0]?.id ?? '');
  const [mailboxId, setMailboxId] = useState(mailboxes[0]?.id ?? '');
  const [mode, setMode] = useState<'smtp' | 'api'>('smtp');
  // null hasta que alguien lo marque o lo desmarque: mientras, lo decide
  // `reconecta` (ver debajo). Vuelve a null al cambiar de servicio o de modo,
  // porque la credencial que se revocaría es otra.
  const [redeploy, setRedeploy] = useState<boolean | null>(null);
  const [result, setResult] = useState<{
    serviceId: string;
    serviceName: string;
    keys: string[];
    kept: string[];
    needsRedeploy: boolean;
    revoked: number;
    /** Detenido desde el panel al conectar: su contenedor conserva la credencial revocada. */
    detenido: boolean;
    /** Había otros cambios sin desplegar al conectar: «Desplegar ahora» compila en vez de reutilizar la versión en marcha. */
    rebuild: boolean;
  } | null>(null);

  const service = deployables.find((s) => s.id === serviceId) ?? deployables[0];
  const mailbox = mailboxes.find((m) => m.id === mailboxId) ?? mailboxes[0];
  // Credenciales vigentes del cliente: las revocadas ya no hacen nada y solo
  // alargarían la lista.
  const appPasswords = (view.summary?.appPasswords ?? []).filter((a) => !a.revokedAt);
  const apiKeys = (view.summary?.apiKeys ?? []).filter((k) => !k.revokedAt);
  // Renovación automática de la contraseña de aplicación del servicio elegido,
  // si Mailway la invalidó al cambiar de motor de correo.
  const renewal = service ? view.renewals?.[service.id] : undefined;
  const renewalNote = renewal ? avisoRenovacion(renewal) : null;

  // Con qué nombres recibe el servicio el correo: los que espera el servicio
  // (su .env.example o su skyway.json) y, si no los nombra, los de siempre.
  const preview = useQuery({
    queryKey: ['mailConnectPreview', projectId, service?.id, mode],
    queryFn: () =>
      api.get<{
        keys: string[];
        kept: string[];
        secretPlaced: boolean;
        conflicts?: string[];
        suggestedMode: 'smtp' | 'api' | null;
        /** Nombres con los que se reconoce la credencial de Skyway del servicio en este modo. */
        credentialNames: string[];
        /** Sin dominios ni healthcheck: casi siempre un bot o un worker. */
        sinDominio: boolean;
        /** Variable que lleva cada papel (`api_url`, `api_key`…), con el nombre que espera el servicio. */
        roleNames?: Record<string, string>;
      }>(`/projects/${projectId}/mail/connect/preview?${new URLSearchParams({ serviceId: service!.id, mode })}`),
    enabled: !!service && view.linked,
    staleTime: 15_000,
    retry: false,
  });

  // Sin la vista previa no se sabe si conectar revoca la credencial que usa el
  // contenedor en marcha: «Conectar» espera a que llegue (si falla, se avisa
  // de la revocación en general y se puede conectar igual).
  const previewCargando = !!service && view.linked && preview.isLoading;
  const credNames = preview.data?.credentialNames ?? [];
  const reconecta = tieneCredencialVigente(mode, credNames, appPasswords, apiKeys);
  const detenido = !!service?.stopped_at;
  const redeployNow = redeploy ?? desplegarPorDefecto(reconecta, detenido);

  const connect = useMutation({
    mutationFn: () =>
      api.post<{ ok: boolean; keys: string[]; kept?: string[]; needsRedeploy: boolean; revoked?: number; rebuild?: boolean }>(`/projects/${projectId}/mail/connect`, {
        serviceId: service?.id,
        mailboxId: mailbox?.id,
        mode,
        redeploy: redeployNow,
      }),
    onSuccess: (res) => {
      if (!service) return;
      setResult({
        serviceId: service.id,
        serviceName: service.name,
        keys: res.keys,
        kept: res.kept ?? [],
        needsRedeploy: res.needsRedeploy,
        revoked: res.revoked ?? 0,
        detenido,
        rebuild: res.rebuild ?? false,
      });
      queryClient.invalidateQueries({ queryKey: ['env', service.id] });
      queryClient.invalidateQueries({ queryKey: ['mailConnectPreview', projectId, service.id] });
      queryClient.invalidateQueries({ queryKey: mailKey(projectId) });
      if (!res.needsRedeploy) queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      toast(`Correo conectado a ${service.name}`, 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Conectado sin desplegar y con la credencial anterior revocada: el servicio
  // no puede enviar hasta el próximo despliegue, así que se ofrece aquí mismo.
  // Lo mismo que la casilla: la versión en marcha con las variables nuevas, no
  // la cabeza de la rama (que podía publicar commits que nadie había pedido).
  const deployNow = useMutation({
    mutationFn: (r: { serviceId: string; rebuild: boolean }) =>
      api.post<{ deployment: Deployment }>(`/projects/${projectId}/mail/redeploy`, { serviceId: r.serviceId, rebuild: r.rebuild }),
    onSuccess: (_res, { serviceId: id }) => {
      setResult((r) => (r && r.serviceId === id ? { ...r, needsRedeploy: false } : r));
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      toast('Despliegue iniciado.', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const elegirServicio = (id: string) => {
    setServiceId(id);
    setRedeploy(null);
  };
  const elegirModo = (m: 'smtp' | 'api') => {
    setMode(m);
    setRedeploy(null);
  };

  if (deployables.length === 0) {
    return (
      <EmptyState
        compact
        className="rounded-lg border border-dashed border-line"
        icon={<Plug />}
        title="No hay servicios a los que conectar el correo"
        description="Crea en este proyecto un servicio de repositorio o de imagen Docker."
      />
    );
  }
  if (mailboxes.length === 0) {
    return (
      <EmptyState
        compact
        className="rounded-lg border border-dashed border-line"
        icon={<Inbox />}
        title="Crea primero un buzón remitente"
        description="El servicio enviará el correo desde uno de los buzones del proyecto."
        action={
          <Button size="sm" variant="secondary" onClick={onGoMailboxes}>
            Ir a Buzones
          </Button>
        }
      />
    );
  }

  const help = MODE_HELP[mode];
  const names = preview.data?.keys ?? help.vars;
  const nombresApi: NombresApi = {
    url: preview.data?.roleNames?.api_url ?? 'MAILWAY_API_URL',
    key: preview.data?.roleNames?.api_key ?? 'MAILWAY_API_KEY',
  };
  const ejemplo = ejemploApi(nombresApi);
  const kept = preview.data?.kept ?? [];
  const suggested = preview.data?.suggestedMode ?? null;
  // Servidor, puerto o URL de otro proveedor puestos a mano: la conexión quedaría a medias.
  const conflicts = preview.data?.secretPlaced ? (preview.data.conflicts ?? []) : [];
  // Tras un cambio de dominio, conectar por SMTP un buzón que aún entra con su
  // usuario anterior lo actualiza, y los dispositivos de la persona dejan de conectar.
  const actualizaUsuario = actualizaUsuarioAlConectar(mode, mailbox, appPasswords, credNames);
  const sinDominio = mode === 'smtp' && !!preview.data?.sinDominio;

  return (
    <div className="flex flex-col gap-3.5">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Servicio">
          <select className="input" value={service?.id ?? ''} onChange={(e) => elegirServicio(e.target.value)}>
            {deployables.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Buzón remitente">
          <select className="input font-mono text-xs" value={mailbox?.id ?? ''} onChange={(e) => setMailboxId(e.target.value)}>
            {mailboxes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.email}
              </option>
            ))}
          </select>
        </Field>
      </div>

      {renewalNote && service && (
        <div
          role={renewalNote.tone === 'ok' ? 'status' : 'alert'}
          className={cx('rounded-lg border px-3.5 py-2.5 text-xs leading-5 text-sub', RENEWAL_TONE[renewalNote.tone])}
        >
          <p className="font-medium text-txt">{renewalNote.title}</p>
          {renewalNote.detail && <p className="mt-0.5">{renewalNote.detail}</p>}
          {renewalNote.deploymentFailed && (
            <Link
              to={`/projects/${projectId}?s=${service.id}&tab=deployments`}
              onClick={onClose}
              className="mt-1 inline-block font-medium text-acc-soft hover:underline"
            >
              Ver los despliegues del servicio
            </Link>
          )}
        </div>
      )}

      <Segmented
        full
        label="Modo de conexión"
        value={mode}
        onChange={elegirModo}
        options={[
          { key: 'smtp', label: 'SMTP' },
          { key: 'api', label: 'API de envío' },
        ]}
      />
      <div className="rounded-lg border border-line bg-bg px-3.5 py-3 text-xs leading-5 text-sub">
        <p>
          <AyudaModo mode={mode} nombres={nombresApi} />
        </p>
        {mode === 'api' && (
          <details className="group mt-1.5">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1 font-medium text-sub hover:text-txt">
              <ChevronDown size={12} className="shrink-0 transition-transform duration-200 ease-out group-open:rotate-180" aria-hidden />
              Ejemplo
            </summary>
            <div className="details-body mt-1.5 flex items-start gap-1">
              <code className="block min-w-0 flex-1 overflow-x-auto whitespace-pre rounded-md bg-term p-2 font-mono text-micro text-txt/[.88]">
                {ejemplo}
              </code>
              <CopyButton value={ejemplo} title="Copiar ejemplo" />
            </div>
          </details>
        )}
        {sinDominio && (
          <p className="mt-1.5 text-txt">
            Este servicio no tiene dominio. Si solo envía correo, como un bot o un worker, se recomienda la API de envío: la clave solo
            envía desde este buzón y no da acceso a su contenido.
          </p>
        )}
        {suggested && suggested !== mode && (
          <p className="mt-1.5 text-warn">
            Este servicio espera {suggested === 'api' ? 'la API de envío' : 'SMTP'}: comprueba el modo antes de conectar.
          </p>
        )}
        <p className="mt-1.5">
          Variables que se añaden al servicio{preview.data ? ', con los nombres que espera el servicio' : ''}:{' '}
          {names.map((v, i) => (
            <span key={v}>
              <span className="font-mono text-txt">{v}</span>
              {i < names.length - 1 ? ', ' : '.'}
            </span>
          ))}{' '}
          Las que ya tienen un valor configurado manualmente no se modifican; el resto de variables se conservan.
        </p>
        {kept.length > 0 && (
          <p className="mt-1.5">
            Se conservan sin cambios: <span className="font-mono text-txt">{kept.join(', ')}</span>.
            {preview.data && !preview.data.secretPlaced && (
              <span className="text-warn"> La credencial no se puede guardar en ninguna variable: elimina o vacía la que tiene un valor configurado manualmente.</span>
            )}
          </p>
        )}
        {conflicts.length > 0 && (
          <p className="mt-1.5 text-warn">
            <span className="font-mono">{conflicts.join(', ')}</span> {conflicts.length === 1 ? 'tiene' : 'tienen'} un valor configurado manualmente
            distinto del de Mailway: con la credencial de Mailway, el servicio se conectaría a otro servidor. Elimina o vacía{' '}
            {conflicts.length === 1 ? 'esa variable' : 'esas variables'} en la pestaña «Variables» del servicio para conectar el correo.
          </p>
        )}
        {preview.isError && (
          <p className="mt-1.5">
            Si el servicio ya estaba conectado en este modo, la credencial anterior se revoca: hasta que se vuelva a desplegar, el
            servicio no podrá enviar correo.
          </p>
        )}
        {reconecta && service && !detenido && (
          <p role={redeployNow ? undefined : 'alert'} className={cx('mt-1.5', !redeployNow && 'text-warn')}>
            «{service.name}» ya tiene una credencial de Skyway en este modo y se revoca al conectar. Sin volver a desplegar, el servicio
            no podrá enviar correo hasta el próximo despliegue
            {mode === 'smtp'
              ? ', y cada intento con la contraseña revocada cuenta para el bloqueo automático de IPs del servidor de correo.'
              : '.'}
          </p>
        )}
        {reconecta && service && detenido && (
          <p className="mt-1.5">
            «{service.name}» ya tiene una credencial de Skyway en este modo y se revoca al conectar. El servicio está detenido: cuando
            quieras ponerlo en marcha, vuelve a desplegarlo en lugar de usar «Iniciar», porque el contenedor detenido conserva la
            credencial revocada.
          </p>
        )}
        {detenido && redeployNow && (
          <p role="alert" className="mt-1.5 text-warn">
            El servicio está detenido: volver a desplegarlo ahora lo pondrá en marcha.
          </p>
        )}
        {actualizaUsuario && mailbox && (
          <p className="mt-1.5 text-warn">
            <span className="break-all font-mono">{mailbox.email}</span> todavía entra con{' '}
            <span className="break-all font-mono">{mailbox.login}</span>: al conectar pasará a entrar con su dirección, y los dispositivos que
            sigan configurados con <span className="break-all font-mono">{mailbox.login}</span> dejarán de conectar hasta que se actualicen.
            La contraseña no cambia.
          </p>
        )}
      </div>

      <label className="flex items-center gap-2 text-sm text-sub">
        <input type="checkbox" className="h-4 w-4 shrink-0 accent-acc" checked={redeployNow} onChange={(e) => setRedeploy(e.target.checked)} />
        Volver a desplegar ahora
      </label>

      {!view.canManage && (
        <p className="text-xs text-subtle">Solo el propietario de la cuenta o un administrador puede conectar el correo a un servicio.</p>
      )}

      <div className="flex justify-end">
        <Button
          onClick={() => connect.mutate()}
          loading={connect.isPending}
          disabled={!view.canManage || !service || !mailbox || blocked || conflicts.length > 0 || previewCargando}
        >
          <Plug size={13} /> Conectar
        </Button>
      </div>

      {result && (
        <div role="status" className="rounded-lg border border-ok/30 bg-ok/[.06] px-3.5 py-3 text-xs leading-5 text-sub">
          <p className="font-medium text-txt">Correo conectado a {result.serviceName}.</p>
          <p className="mt-1">
            Se han añadido las variables{' '}
            {result.keys.map((k, i) => (
              <span key={k}>
                <span className="font-mono text-txt">{k}</span>
                {i < result.keys.length - 1 ? ', ' : '.'}
              </span>
            ))}{' '}
            Los valores no se muestran aquí; puedes consultarlos en la pestaña «Variables» del servicio.
          </p>
          {result.kept.length > 0 && (
            <p className="mt-1">
              No se han modificado porque tienen un valor configurado manualmente: <span className="font-mono text-txt">{result.kept.join(', ')}</span>.
            </p>
          )}
          {result.revoked > 0 && result.needsRedeploy ? (
            <div role="alert" className="mt-2 rounded-md border border-warn/30 bg-warn/[.07] px-3 py-2">
              <p className="text-warn">
                {result.detenido
                  ? 'Se ha revocado la credencial anterior. El servicio está detenido: cuando quieras ponerlo en marcha, vuelve a desplegarlo en lugar de usar «Iniciar», porque el contenedor detenido conserva la credencial revocada.'
                  : 'Se ha revocado la credencial anterior: el servicio no podrá enviar correo hasta que se vuelva a desplegar.'}
              </p>
              <Button
                size="sm"
                variant="secondary"
                className="mt-2"
                onClick={() => deployNow.mutate({ serviceId: result.serviceId, rebuild: result.rebuild })}
                loading={deployNow.isPending}
              >
                <Rocket size={12} /> Desplegar ahora
              </Button>
            </div>
          ) : (
            <>
              {result.revoked > 0 && <p className="mt-1">Se ha revocado la credencial que el servicio tenía antes.</p>}
              <p className="mt-1">
                {result.needsRedeploy
                  ? 'Es necesario volver a desplegar el servicio para aplicar los cambios.'
                  : 'Se ha iniciado un nuevo despliegue del servicio.'}
              </p>
            </>
          )}
          <Link
            to={`/projects/${projectId}?s=${result.serviceId}&tab=variables`}
            onClick={onClose}
            className="mt-1.5 inline-block font-medium text-acc-soft hover:underline"
          >
            Ver las variables del servicio
          </Link>
        </div>
      )}

      {(appPasswords.length > 0 || apiKeys.length > 0) && (
        <div className="border-t border-line pt-3.5">
          <p className="flex items-center gap-1.5 text-xs font-medium text-sub">
            <KeyRound size={13} /> Credenciales de envío vigentes
          </p>
          <p className="mt-0.5 text-xs text-subtle">
            Contraseñas de aplicación y claves de API del cliente de correo. Revoca las que ya no se utilicen: dejan de funcionar al
            instante.
          </p>
          <div className="mt-2 rounded-lg border border-line">
            {appPasswords.map((a) => (
              <CredentialRow
                key={a.id}
                kind="SMTP"
                name={a.name}
                detail={a.email}
                createdAt={a.createdAt}
                invalidated={!!a.invalidatedAt}
                canManage={view.canManage}
                onRevoke={() => onRevoke({ kind: 'app', item: a })}
              />
            ))}
            {apiKeys.map((k) => (
              <CredentialRow
                key={k.id}
                kind="API"
                name={k.name}
                detail={`${k.prefix}… · ${k.senderEmail}${k.lastUsedAt ? ` · último uso: ${fmtDateTime(k.lastUsedAt)}` : ''}`}
                createdAt={k.createdAt}
                canManage={view.canManage}
                onRevoke={() => onRevoke({ kind: 'key', item: k })}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function CredentialRow({
  kind,
  name,
  detail,
  createdAt,
  invalidated = false,
  canManage,
  onRevoke,
}: {
  kind: 'SMTP' | 'API';
  name: string;
  detail: string;
  createdAt: number | null;
  /** Mailway la invalidó al cambiar de motor de correo: ya no funciona, pero se puede revocar. */
  invalidated?: boolean;
  canManage: boolean;
  onRevoke: () => void;
}) {
  return (
    <div className="flex items-center gap-3 border-b border-line/60 bg-bg px-3.5 py-2.5 last:border-b-0">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2">
          <Chip size="sm">{kind}</Chip>
          <span className="break-all font-mono text-xs text-txt">{name}</span>
          {invalidated && (
            <Chip size="sm" tone="warn" dot title="Ha dejado de funcionar tras la actualización del servidor de correo.">
              Invalidada
            </Chip>
          )}
        </p>
        <p className="mt-0.5 break-all text-xs text-subtle">
          {detail}
          {createdAt ? ` · creada ${fmtDateTime(createdAt)}` : ''}
        </p>
      </div>
      {canManage && (
        <Button size="sm" variant="ghost" onClick={onRevoke} className="shrink-0 text-err hover:bg-err/[.1]">
          <Ban size={12} /> Revocar
        </Button>
      )}
    </div>
  );
}
