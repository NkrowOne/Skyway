import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, Cloud, Download, RefreshCw } from 'lucide-react';
import { api } from '../../api';
import { entregaMientrasMxFuera, nombreDns, spfSugeridosPorNombre } from '../../correo';
import { MailDomain, MailDomainConflict } from '../../types';
import { cx, fmtDateTime } from '../../utils';
import { Button, Chip, ConfirmModal, CopyButton, ErrorState, Skeleton, useToast } from '../ui';
import { DOMAIN_STATUS } from './comun';
import { WebmailSection } from './WebmailDominio';

/** Un dominio de correo: estado, registros DNS y sus acciones. */

/**
 * Descarga un fichero de la API con la sesión del navegador. Un error llega en
 * JSON (`{ error }`) y se lanza con su mensaje para mostrarlo.
 */
async function downloadFromApi(path: string, filename: string): Promise<void> {
  const res = await fetch(`/api${path}`, { credentials: 'same-origin' });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Error ${res.status}`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function DomainCard({
  projectId,
  domain,
  blocked,
  canManage,
  isAdmin,
  cloudflare,
  onInvalidate,
  onCloudflare,
}: {
  projectId: string;
  domain: MailDomain;
  blocked: boolean;
  canManage: boolean;
  isAdmin: boolean;
  cloudflare: boolean;
  onInvalidate: () => void;
  onCloudflare: () => void;
}) {
  const toast = useToast();
  const [showDns, setShowDns] = useState(false);
  const [showWebmail, setShowWebmail] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [confirmarZona, setConfirmarZona] = useState(false);
  const status = DOMAIN_STATUS[domain.status] ?? DOMAIN_STATUS.pending_dns;

  // ¿Recibe hoy el correo en otro proveedor? Un dominio verificado tiene el MX aquí: no hace falta preguntar.
  const conflicto = useQuery({
    queryKey: ['mailConflicto', projectId, domain.id],
    queryFn: () => api.get<MailDomainConflict>(`/projects/${projectId}/mail/domains/${domain.id}/conflicto`),
    enabled: domain.status !== 'active',
    staleTime: 300_000,
    retry: false,
  });
  const otroProveedor = conflicto.data?.hayOtroProveedor ? conflicto.data : null;
  // SPF con el que sustituir el actual (el actual más lo que le falta), por nombre de registro.
  const spfPorNombre = spfSugeridosPorNombre(domain.dns.checks);
  const spfSugerido = spfPorNombre.get(nombreDns(domain.domain)) ?? null;

  const downloadZone = async () => {
    setConfirmarZona(false);
    setDownloading(true);
    try {
      await downloadFromApi(`/projects/${projectId}/mail/domains/${domain.id}/zonefile`, `${domain.domain}-mailway-recomendados.txt`);
    } catch (err) {
      toast((err as Error).message, 'err');
    } finally {
      setDownloading(false);
    }
  };

  const dns = useQuery({
    queryKey: ['mailDns', projectId, domain.id],
    queryFn: () => api.get<{ records: { type: string; name: string; content: string }[] }>(
      `/projects/${projectId}/mail/domains/${domain.id}/dns`,
    ),
    enabled: showDns,
    staleTime: 60_000,
  });

  const verify = useMutation({
    mutationFn: () => api.post<{ domain: MailDomain }>(`/projects/${projectId}/mail/domains/${domain.id}/verify`),
    onSuccess: (res) => {
      onInvalidate();
      toast(
        res.domain.status === 'active'
          ? `${domain.domain}: todos los registros obligatorios son correctos`
          : `${domain.domain}: ${res.domain.dns.requiredOk} de ${res.domain.dns.requiredTotal} registros obligatorios correctos`,
        res.domain.status === 'active' ? 'ok' : 'info',
      );
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const pendientes = domain.dns.checks.filter((c) => c.required && c.status !== 'ok');

  return (
    <div className="rounded-lg border border-line bg-bg">
      <ConfirmModal
        open={confirmarZona}
        onClose={() => setConfirmarZona(false)}
        onConfirm={() => void downloadZone()}
        title="El dominio recibe el correo en otro proveedor"
        message={`El fichero de zona incluye un MX hacia este servidor. Importarlo ahora añadiría ese MX junto a ${
          otroProveedor?.mxActuales.join(', ') ?? 'los actuales'
        }: el correo se repartiría entre los dos proveedores y parte se perdería. Impórtalo solo al hacer el cambio, después de eliminar los MX del proveedor anterior.`}
        confirmLabel="Descargar igualmente"
        confirmVariant="secondary"
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-3">
        <div className="min-w-0 flex-1 basis-48">
          <p className="flex flex-wrap items-center gap-2">
            <span className="break-all font-mono text-sm font-medium text-txt">{domain.domain}</span>
            <Chip size="sm" tone={status.tone} dot>
              {status.label}
            </Chip>
            {domain.ownershipPending && (
              <Chip size="sm" tone="warn" dot>
                Propiedad pendiente
              </Chip>
            )}
          </p>
          <p className="tnum mt-0.5 text-xs text-subtle">
            {domain.dns.requiredTotal > 0
              ? `${domain.dns.requiredOk}/${domain.dns.requiredTotal} registros obligatorios correctos`
              : 'Pendiente de comprobar los registros DNS'}
            {domain.lastCheckedAt ? ` · comprobado ${fmtDateTime(domain.lastCheckedAt)}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="secondary" onClick={() => verify.mutate()} loading={verify.isPending}>
            <RefreshCw size={12} /> Verificar ahora
          </Button>
          {cloudflare && (
            <Button size="sm" variant="secondary" onClick={onCloudflare}>
              <Cloud size={12} /> Configurar en Cloudflare
            </Button>
          )}
        </div>
      </div>

      {otroProveedor && (
        <div role="note" className="flex items-start gap-1.5 border-t border-line/60 bg-warn/[.06] px-3.5 py-2.5 text-xs text-sub">
          <AlertTriangle size={12} className="mt-0.5 shrink-0 text-warn" />
          <div className="min-w-0 space-y-1">
            <p>
              <span className="font-medium text-txt">Este dominio recibe el correo en otro proveedor</span> (MX:{' '}
              <span className="break-all font-mono">{otroProveedor.mxActuales.join(', ')}</span>).{' '}
              {entregaMientrasMxFuera(domain.domain, domain.recepcionExterna, isAdmin)}
            </p>
            {otroProveedor.avisoMtaSts && <p>{otroProveedor.avisoMtaSts}</p>}
          </div>
        </div>
      )}

      {domain.ownershipPending && (
        <div className="border-t border-line/60 px-3.5 py-2.5 text-xs text-sub">
          <p>
            Antes de crear buzones es necesario comprobar que el dominio es tuyo: añade el siguiente registro en el proveedor de DNS
            del dominio y pulsa «Verificar ahora». Este registro no cambia dónde se recibe el correo; apuntar el MX a este servidor
            también lo comprueba, pero traslada aquí todo el correo del dominio.
          </p>
          {domain.ownershipRecord && (
            <div className="mt-2 flex flex-col gap-1 rounded-md border border-line bg-surface px-3 py-2 sm:flex-row sm:items-start sm:gap-3">
              <span className="w-14 shrink-0 font-mono font-semibold text-txt">{domain.ownershipRecord.type}</span>
              <span className="flex min-w-0 items-start gap-1 sm:w-48 sm:shrink-0">
                <span className="min-w-0 break-all font-mono text-sub">{domain.ownershipRecord.name}</span>
                <CopyButton value={domain.ownershipRecord.name} title="Copiar nombre" className="-my-0.5 shrink-0" />
              </span>
              <span className="flex min-w-0 flex-1 items-start gap-1">
                <span className="min-w-0 flex-1 break-all font-mono text-txt">{domain.ownershipRecord.content}</span>
                <CopyButton value={domain.ownershipRecord.content} title="Copiar valor" className="-my-0.5 shrink-0" />
              </span>
            </div>
          )}
        </div>
      )}

      {pendientes.length > 0 && (
        <ul className="space-y-1 border-t border-line/60 px-3.5 py-2.5 text-xs">
          {pendientes.map((c) => (
            <li key={c.id} className="flex items-start gap-1.5 text-sub">
              <AlertTriangle size={12} className="mt-0.5 shrink-0 text-warn" />
              <span className="min-w-0">
                <span className="font-medium text-txt">{c.label}</span>
                {c.status === 'mismatch' ? ': el valor publicado no coincide con el esperado.' : c.status === 'missing' ? ': no se ha encontrado el registro.' : ': no se ha podido comprobar.'}
                {c.help ? ` ${c.help}` : ''}
                {c.suggested && (
                  <span className="mt-1 flex items-start gap-1">
                    <span className="shrink-0">Sustituye el actual por:</span>
                    <span className="min-w-0 break-all font-mono text-txt">{c.suggested}</span>
                    <CopyButton value={c.suggested} title="Copiar el valor combinado" className="-my-0.5 shrink-0" />
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="border-t border-line/60">
        <button
          type="button"
          onClick={() => setShowDns((v) => !v)}
          aria-expanded={showDns}
          className="flex w-full items-center gap-1.5 px-3.5 py-2 text-left text-xs font-medium text-sub hover:text-txt max-sm:py-3"
        >
          <ChevronDown size={12} className={cx('shrink-0 transition-transform duration-200', showDns && 'rotate-180')} />
          Registros DNS
        </button>
        {showDns && (
          <div className="px-3.5 pb-3">
            {dns.isLoading ? (
              <Skeleton className="h-20 w-full rounded-md" />
            ) : dns.isError || !dns.data ? (
              <ErrorState
                compact
                title="No se han podido cargar los registros"
                error={dns.error}
                onRetry={() => dns.refetch()}
                retrying={dns.isFetching}
              />
            ) : dns.data.records.length === 0 ? (
              <p className="text-xs text-subtle">Mailway no ha indicado ningún registro para este dominio.</p>
            ) : (
              <>
                <p className="mb-2 text-xs text-subtle">
                  Crea estos registros en el proveedor de DNS del dominio
                  {spfPorNombre.size > 0 ? '; el SPF que ya existe no se crea: se sustituye por el valor combinado que se indica' : ''}.
                </p>
                <div className="overflow-hidden rounded-md border border-line">
                  {dns.data.records.map((r, i) => {
                    // Un SPF que ya existe se combina, nunca se duplica: con dos, ninguno vale.
                    const esSpf = r.type === 'TXT' && /^"?v=spf1(\s|"|$)/i.test(r.content.trim());
                    const spfDeLaFila = esSpf ? (spfPorNombre.get(nombreDns(r.name)) ?? null) : null;
                    const valor = spfDeLaFila ?? r.content;
                    return (
                      <div
                        key={`${r.type}-${r.name}-${i}`}
                        className="flex flex-col gap-1 border-b border-line/60 bg-surface px-3 py-2 text-xs last:border-b-0 sm:flex-row sm:items-start sm:gap-3"
                      >
                        <span className="w-14 shrink-0 font-mono font-semibold text-txt">{r.type}</span>
                        <span className="flex min-w-0 items-start gap-1 sm:w-48 sm:shrink-0">
                          <span className="min-w-0 break-all font-mono text-sub">{r.name}</span>
                          <CopyButton value={r.name} title="Copiar nombre" className="-my-0.5 shrink-0" />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-start gap-1">
                            <span className="min-w-0 flex-1 break-all font-mono text-txt">{valor}</span>
                            <CopyButton value={valor} title="Copiar valor" className="-my-0.5 shrink-0" />
                          </span>
                          {spfDeLaFila && (
                            <span className="text-subtle">Sustituye el SPF actual por este valor: combina el que ya tiene con este servidor.</span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
                <div className="mt-2.5 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-xs leading-5 text-subtle">
                    Para crear todos los registros en una sola operación, descarga el fichero de zona e impórtalo en Cloudflare, en DNS →
                    Registros → Importar y exportar, sin activar el proxy. Importar añade y no sustituye: los registros de los
                    servicios de este proyecto que usan el dominio van comentados (elimina antes el registro actual de ese nombre) y,
                    si el dominio ya tiene un SPF, no importes el del fichero: combínalos en uno
                    {spfSugerido ? <> (<span className="break-all font-mono">{spfSugerido}</span>)</> : ''}.
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => (otroProveedor ? setConfirmarZona(true) : void downloadZone())}
                    loading={downloading}
                    className="shrink-0"
                  >
                    <Download size={12} /> Descargar fichero de zona
                  </Button>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      <div className="border-t border-line/60">
        <button
          type="button"
          onClick={() => setShowWebmail((v) => !v)}
          aria-expanded={showWebmail}
          className="flex w-full items-center gap-1.5 px-3.5 py-2 text-left text-xs font-medium text-sub hover:text-txt max-sm:py-3"
        >
          <ChevronDown size={12} className={cx('shrink-0 transition-transform duration-200', showWebmail && 'rotate-180')} />
          <span className="min-w-0 break-all">Webmail en webmail.{domain.domain}</span>
        </button>
        {showWebmail && (
          <div className="px-3.5 pb-3">
            <WebmailSection projectId={projectId} domain={domain} blocked={blocked} canManage={canManage} cloudflare={cloudflare} />
          </div>
        )}
      </div>
    </div>
  );
}
