import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { KeyRound, TriangleAlert } from 'lucide-react';
import { api } from '../../api';
import { SiteState } from '../../types';
import { timeAgo } from '../../utils';
import { Button, ConfirmModal, CopyButton, useToast } from '../ui';

function Dato({ etiqueta, valor, copiable = true, nota }: { etiqueta: string; valor: string; copiable?: boolean; nota?: string }) {
  return (
    <div className="flex items-center gap-2 border-b border-line/60 px-3 py-2 last:border-b-0">
      <span className="w-24 shrink-0 text-xs text-subtle">{etiqueta}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-txt" title={valor}>
        {valor}
      </span>
      {nota && <span className="shrink-0 text-micro text-subtle">{nota}</span>}
      {copiable && <CopyButton value={valor} title={`Copiar ${etiqueta.toLowerCase()}`} />}
    </div>
  );
}

/**
 * Credenciales propias de la web: un usuario y una contraseña que solo sirven
 * para subir su contenido, como la cuenta de FTP de un hosting. Se entregan a
 * quien mantiene la web sin darle una cuenta en el panel.
 */
export default function AccesoWeb({
  serviceId,
  site,
  onChanged,
}: {
  serviceId: string;
  site: SiteState;
  onChanged: () => void;
}) {
  const toast = useToast();
  // La contraseña solo existe en la respuesta que la crea: se guarda aquí
  // mientras la pestaña siga abierta, para poder copiarla.
  const [clave, setClave] = useState<string | null>(null);
  const [confirmar, setConfirmar] = useState<'renovar' | 'retirar' | null>(null);

  const [acepto, setAcepto] = useState(false);
  // Un cliente acepta el aviso de riesgo antes de tener contraseña.
  const falta = !!site.notice && !site.notice.accepted && !acepto;

  const emitir = useMutation({
    mutationFn: () => api.post<{ username: string; password: string }>(`/services/${serviceId}/site/access`, acepto ? { acepto: true } : {}),
    onSuccess: (data) => {
      setClave(data.password);
      setConfirmar(null);
      toast('Credenciales creadas. Copia la contraseña.', 'ok');
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const retirar = useMutation({
    mutationFn: () => api.del(`/services/${serviceId}/site/access`),
    onSuccess: () => {
      setClave(null);
      setConfirmar(null);
      toast('Credenciales eliminadas.', 'ok');
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const equipo = <AccesoEquipo serviceId={serviceId} site={site} onChanged={onChanged} />;
  const acceso = site.access;
  const sinTls = site.endpoints.dav.startsWith('http://');

  if (!acceso) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-xs leading-relaxed text-sub">
          Usuario y contraseña para subir archivos a esta web, sin acceso al panel.
        </p>
        {site.blocked && <p className="text-xs text-err">{site.blocked}</p>}
        {site.notice && !site.notice.accepted && (
          <div className="rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs leading-relaxed text-sub">
            <p>{site.notice.text}</p>
            <label className="mt-2 flex items-start gap-2 font-medium text-txt">
              <input type="checkbox" checked={acepto} onChange={(e) => setAcepto(e.target.checked)} className="mt-0.5" />
              <span>{site.notice.box}</span>
            </label>
          </div>
        )}
        <div>
          <Button size="sm" variant="secondary" loading={emitir.isPending} disabled={falta || !!site.blocked} onClick={() => emitir.mutate()}>
            <KeyRound size={13} /> Crear credenciales
          </Button>
        </div>
        {equipo}
      </div>
    );
  }

  const claveVisible = clave ?? 'CONTRASEÑA';
  const curl = `curl -u ${acceso.username}:${claveVisible} --data-binary @web.zip ${site.endpoints.deploy}`;

  return (
    <div className="flex flex-col gap-3">
      <div className="overflow-hidden rounded-xl border border-line bg-bg">
        <Dato etiqueta="Servidor" valor={site.endpoints.dav} />
        <Dato etiqueta="Usuario" valor={acceso.username} />
        {clave ? (
          <Dato etiqueta="Contraseña" valor={clave} />
        ) : (
          <Dato etiqueta="Contraseña" valor="••••••••••••" copiable={false} nota="Oculta" />
        )}
      </div>
      {clave && (
        <p className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs text-sub">
          <TriangleAlert size={13} className="mt-px shrink-0 text-warn" aria-hidden />
          <span>Copia la contraseña ahora. No se volverá a mostrar.</span>
        </p>
      )}
      {sinTls && (
        <p className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs text-sub">
          <TriangleAlert size={13} className="mt-px shrink-0 text-warn" aria-hidden />
          <span>El panel no utiliza HTTPS. Configura su dominio antes de compartir estas credenciales.</span>
        </p>
      )}

      <div className="text-xs leading-relaxed text-sub">
        <p className="font-medium text-txt">FileZilla o WinSCP (SFTP)</p>
        <p className="mt-1">
          Servidor <span className="font-mono">sftp://{site.sftp.servidor}</span>, puerto <span className="font-mono">{site.sftp.puerto}</span>, con este
          usuario y contraseña.
        </p>
        {site.sftp.huella && (
          <p className="mt-1">
            La primera vez, el programa muestra la huella del servidor. Debe ser <span className="break-all font-mono">{site.sftp.huella}</span>.
          </p>
        )}
      </div>

      <div className="text-xs leading-relaxed text-sub">
        <p className="font-medium text-txt">Conectar como carpeta de red</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          <li>Windows: Este equipo → Conectar a unidad de red.</li>
          <li>macOS: Finder → Ir → Conectarse al servidor.</li>
          <li>
            Linux: Archivos → Otras ubicaciones, con <span className="font-mono">davs://</span>.
          </li>
          <li>Cyberduck o WinSCP: conexión WebDAV.</li>
        </ul>
        <p className="mt-2">Publicación automática tras cada cambio.</p>
      </div>

      <div className="text-xs text-sub">
        <p className="font-medium text-txt">Subir un ZIP por comando</p>
        <div className="mt-1 flex items-start gap-2 rounded-lg border border-line bg-bg px-3 py-2">
          <code className="min-w-0 flex-1 break-all font-mono text-micro text-sub">{curl}</code>
          <CopyButton value={curl} title="Copiar comando" />
        </div>
        <p className="mt-1 text-subtle">Sustituye la web y la publica.</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" disabled={!!site.blocked} onClick={() => setConfirmar('renovar')}>
          Cambiar contraseña
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmar('retirar')}>
          Eliminar credenciales
        </Button>
        <span className="ml-auto text-micro text-subtle">
          {acceso.lastUsedAt ? `Último uso: ${timeAgo(acceso.lastUsedAt)}` : 'Sin uso'}
        </span>
      </div>

      {equipo}

      <ConfirmModal
        open={confirmar === 'renovar'}
        onClose={() => setConfirmar(null)}
        onConfirm={() => emitir.mutate()}
        loading={emitir.isPending}
        title="Cambiar contraseña"
        message="La contraseña actual dejará de funcionar."
        confirmLabel="Cambiar"
        confirmVariant="primary"
      />
      <ConfirmModal
        open={confirmar === 'retirar'}
        onClose={() => setConfirmar(null)}
        onConfirm={() => retirar.mutate()}
        loading={retirar.isPending}
        title="Eliminar credenciales"
        message="El usuario y la contraseña dejarán de funcionar. La web no cambia."
        confirmLabel="Eliminar"
      />
    </div>
  );
}

/** La clave del equipo de Nubimio: aparte de la del cliente, caduca en 30 días y solo la crea un administrador. */
function AccesoEquipo({ serviceId, site, onChanged }: { serviceId: string; site: SiteState; onChanged: () => void }) {
  const toast = useToast();
  const [clave, setClave] = useState<{ username: string; password: string } | null>(null);
  const emitir = useMutation({
    mutationFn: () => api.post<{ username: string; password: string }>(`/services/${serviceId}/site/access-equipo`),
    onSuccess: (data) => {
      setClave(data);
      toast('Clave del equipo creada. Copia la contraseña.', 'ok');
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const retirar = useMutation({
    mutationFn: () => api.del(`/sitios/accesos/${serviceId}?tipo=equipo`),
    onSuccess: () => {
      setClave(null);
      toast('Clave del equipo eliminada.', 'ok');
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-3 text-xs text-sub">
      <p className="font-medium text-txt">Acceso del equipo (SFTP)</p>
      {site.clientChangedAt && (
        <p className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2">
          <TriangleAlert size={13} className="mt-px shrink-0 text-warn" aria-hidden />
          <span>El cliente cambió archivos {timeAgo(site.clientChangedAt)}. Revísalos antes de publicar cambios encima.</span>
        </p>
      )}
      {clave && (
        <div className="overflow-hidden rounded-xl border border-line bg-bg">
          <Dato etiqueta="Servidor" valor={`sftp://${site.sftp.servidor}`} />
          <Dato etiqueta="Puerto" valor={String(site.sftp.puerto)} />
          <Dato etiqueta="Usuario" valor={clave.username} />
          <Dato etiqueta="Contraseña" valor={clave.password} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" loading={emitir.isPending} onClick={() => emitir.mutate()}>
          <KeyRound size={13} /> {site.teamAccess ? 'Cambiar clave del equipo' : 'Crear clave del equipo'}
        </Button>
        {site.teamAccess && (
          <Button size="sm" variant="ghost" loading={retirar.isPending} onClick={() => retirar.mutate()}>
            Eliminar
          </Button>
        )}
        <span className="ml-auto text-micro text-subtle">
          {site.teamAccess ? `Caduca el ${new Date(site.teamAccess.expiresAt).toLocaleDateString('es-ES')}` : 'Caduca a los 30 días'}
        </span>
      </div>
    </div>
  );
}
