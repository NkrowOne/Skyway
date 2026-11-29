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

  const emitir = useMutation({
    mutationFn: () => api.post<{ username: string; password: string }>(`/services/${serviceId}/site/access`),
    onSuccess: (data) => {
      setClave(data.password);
      setConfirmar(null);
      toast('Credenciales creadas. Copia la contraseña ahora: no se podrá volver a consultar.', 'ok');
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const retirar = useMutation({
    mutationFn: () => api.del(`/services/${serviceId}/site/access`),
    onSuccess: () => {
      setClave(null);
      setConfirmar(null);
      toast('Credenciales retiradas.', 'ok');
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const acceso = site.access;
  const sinTls = site.endpoints.dav.startsWith('http://');

  if (!acceso) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-xs leading-relaxed text-sub">
          Crea un usuario y una contraseña propios de esta web para subir su contenido sin cuenta en el panel: como una carpeta
          de red (WebDAV) desde Windows, macOS o Linux, o con un ZIP desde un script. Solo dan acceso a los archivos de esta web.
        </p>
        <div>
          <Button size="sm" variant="secondary" loading={emitir.isPending} onClick={() => emitir.mutate()}>
            <KeyRound size={13} /> Crear credenciales
          </Button>
        </div>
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
          <Dato etiqueta="Contraseña" valor="••••••••••••" copiable={false} nota="No se puede consultar" />
        )}
      </div>
      {clave && (
        <p className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs text-sub">
          <TriangleAlert size={13} className="mt-px shrink-0 text-warn" aria-hidden />
          <span>Copia la contraseña ahora. Al salir de esta pestaña no se podrá volver a consultar; solo generar una nueva.</span>
        </p>
      )}
      {sinTls && (
        <p className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[.08] px-3 py-2 text-xs text-sub">
          <TriangleAlert size={13} className="mt-px shrink-0 text-warn" aria-hidden />
          <span>
            El panel no se está sirviendo por HTTPS: la contraseña viajaría sin cifrar y Windows rechaza la conexión. Configura
            el dominio del panel antes de entregar estas credenciales.
          </span>
        </p>
      )}

      <div className="text-xs leading-relaxed text-sub">
        <p className="font-medium text-txt">Conectar como carpeta de red</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          <li>Windows: Explorador de archivos → «Este equipo» → «Conectar a unidad de red», con la dirección del servidor.</li>
          <li>macOS: Finder → «Ir» → «Conectarse al servidor».</li>
          <li>Linux: «Archivos» → «Otras ubicaciones», cambiando <span className="font-mono">https://</span> por <span className="font-mono">davs://</span>.</li>
          <li>Cyberduck, WinSCP o rclone: conexión WebDAV (HTTPS) con los mismos datos.</li>
        </ul>
        <p className="mt-2">Los cambios se publican solos unos segundos después del último archivo.</p>
      </div>

      <div className="text-xs text-sub">
        <p className="font-medium text-txt">Publicar un ZIP desde un script</p>
        <div className="mt-1 flex items-start gap-2 rounded-lg border border-line bg-bg px-3 py-2">
          <code className="min-w-0 flex-1 break-all font-mono text-micro text-sub">{curl}</code>
          <CopyButton value={curl} title="Copiar comando" />
        </div>
        <p className="mt-1 text-subtle">Sustituye el contenido de la web por el del ZIP y la publica.</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" onClick={() => setConfirmar('renovar')}>
          Generar contraseña nueva
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmar('retirar')}>
          Retirar credenciales
        </Button>
        <span className="ml-auto text-micro text-subtle">
          {acceso.lastUsedAt ? `Último uso ${timeAgo(acceso.lastUsedAt)}` : 'Sin usar todavía'}
        </span>
      </div>

      <ConfirmModal
        open={confirmar === 'renovar'}
        onClose={() => setConfirmar(null)}
        onConfirm={() => emitir.mutate()}
        loading={emitir.isPending}
        title="Generar una contraseña nueva"
        message="La contraseña actual dejará de funcionar. Quien la utilice tendrá que actualizarla en su programa."
        confirmLabel="Generar"
        confirmVariant="primary"
      />
      <ConfirmModal
        open={confirmar === 'retirar'}
        onClose={() => setConfirmar(null)}
        onConfirm={() => retirar.mutate()}
        loading={retirar.isPending}
        title="Retirar las credenciales"
        message="El usuario y la contraseña de la web dejarán de funcionar. El contenido y la web publicada no cambian."
        confirmLabel="Retirar"
      />
    </div>
  );
}
