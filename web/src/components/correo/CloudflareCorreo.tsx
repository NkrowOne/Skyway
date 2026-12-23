import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Cloud, RotateCcw } from 'lucide-react';
import { api } from '../../api';
import { MailCloudflarePlan, MailCloudflareResult, MailDomain } from '../../types';
import { Tone } from '../../utils';
import { Button, Chip, EmptyState, ErrorState, Modal, Skeleton, useToast } from '../ui';
import { DOMAIN_STATUS } from './comun';

/** Registros de correo en Cloudflare: qué va a cambiar y aplicarlo. */

const CHANGE_LABEL: Record<MailCloudflarePlan['changes'][number]['action'], { tone: Tone; label: string }> = {
  create: { tone: 'info', label: 'Crear' },
  update: { tone: 'warn', label: 'Actualizar' },
  keep: { tone: 'ok', label: 'Sin cambios' },
  conflict: { tone: 'err', label: 'Conflicto' },
};

export function CloudflareDialog({
  projectId,
  domain,
  canManage,
  onClose,
  onApplied,
}: {
  projectId: string;
  domain: MailDomain;
  canManage: boolean;
  onClose: () => void;
  onApplied: () => void;
}) {
  const toast = useToast();
  const [replaceConflicts, setReplaceConflicts] = useState(false);
  // Conflictos elegidos uno a uno («TIPO:nombre»), con un Mailway que lo admite.
  const [seleccion, setSeleccion] = useState<string[]>([]);
  const [confirmarDeshacer, setConfirmarDeshacer] = useState(false);
  const [result, setResult] = useState<MailCloudflareResult | null>(null);

  const plan = useQuery({
    queryKey: ['mailCf', projectId, domain.id],
    queryFn: () => api.get<MailCloudflarePlan>(`/projects/${projectId}/mail/domains/${domain.id}/cloudflare`),
    // El plan compara con la zona en vivo: cada apertura lo recalcula.
    staleTime: 0,
    gcTime: 0,
  });

  const porRegistro = !!plan.data?.porRegistro;
  const apply = useMutation({
    mutationFn: () =>
      api.post<MailCloudflareResult>(
        `/projects/${projectId}/mail/domains/${domain.id}/cloudflare/apply`,
        porRegistro ? { replace: seleccion } : { replaceConflicts },
      ),
    onSuccess: (res) => {
      setResult(res);
      onApplied();
      toast(res.errors.length ? 'Cambios aplicados con errores' : 'Registros DNS aplicados en Cloudflare', res.errors.length ? 'err' : 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Deshace el último cambio: vuelve lo que reemplazó y se retira lo que se creó en su lugar.
  const deshacer = useMutation({
    mutationFn: () =>
      api.post<{ restaurados: { type: string; name: string }[]; retirados: { type: string; name: string }[] }>(
        `/projects/${projectId}/mail/domains/${domain.id}/cloudflare/undo`,
      ),
    onSuccess: (res) => {
      setConfirmarDeshacer(false);
      onApplied();
      void plan.refetch();
      toast(`Cambio deshecho: ${res.restaurados.length} registro(s) restaurado(s) y ${res.retirados.length} retirado(s).`, 'ok');
    },
    onError: (err: Error) => {
      setConfirmarDeshacer(false);
      toast(err.message, 'err');
    },
  });

  const p = plan.data;
  const clave = (c: { type: string; name: string }) => `${c.type.toUpperCase()}:${c.name}`;
  const alternar = (k: string) => setSeleccion((prev) => (prev.includes(k) ? prev.filter((x) => x !== k) : [...prev, k]));
  // «Hacer el cambio de proveedor»: el MX y lo que se crea con él (SPF y DMARC); el resto se conserva.
  const delCambio = p ? p.changes.filter((c) => c.action === 'conflict' && c.alCambiar && c.reemplazable !== false) : [];
  const cambioProveedor = delCambio.some((c) => c.type === 'MX') ? delCambio.map(clave) : [];
  const pendientes = p
    ? p.summary.create + p.summary.update + (porRegistro ? seleccion.length : replaceConflicts ? p.summary.conflict : 0)
    : 0;

  return (
    <Modal open onClose={onClose} title={`Cloudflare · ${domain.domain}`} wide>
      {plan.isLoading ? (
        <div className="flex flex-col gap-2" aria-busy>
          <Skeleton className="h-5 w-1/2" />
          <Skeleton className="h-32 w-full rounded-lg" />
        </div>
      ) : plan.isError || !p ? (
        <ErrorState compact title="No se ha podido consultar Cloudflare" error={plan.error} onRetry={() => plan.refetch()} retrying={plan.isFetching} />
      ) : result ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-sub">
            {result.applied.length === 0 ? 'No se ha aplicado ningún cambio.' : `Se han aplicado ${result.applied.length} cambio(s) en la zona.`}
          </p>
          {result.applied.length > 0 && (
            <ul className="space-y-1 rounded-lg border border-line bg-bg px-3 py-2 text-xs">
              {result.applied.map((a, i) => (
                <li key={`${a.type}-${a.name}-${i}`} className="break-all font-mono text-sub">
                  {a.action === 'create' ? 'Creado' : a.action === 'replace' ? 'Reemplazado' : 'Actualizado'} · {a.type} {a.name}
                </li>
              ))}
            </ul>
          )}
          {result.errors.length > 0 && (
            <ul role="alert" className="space-y-1 rounded-lg border border-err/30 bg-err/[.07] px-3 py-2 text-xs text-err">
              {result.errors.map((e, i) => (
                <li key={`${e.type}-${e.name}-${i}`} className="break-all">
                  {e.type} {e.name}: {e.error}
                </li>
              ))}
            </ul>
          )}
          {result.domain && (
            <p className="text-xs text-subtle">
              Estado del dominio: {DOMAIN_STATUS[result.domain.status]?.label ?? result.domain.status} ({result.domain.dns.requiredOk}/
              {result.domain.dns.requiredTotal} registros obligatorios correctos). La propagación del DNS puede tardar unos minutos.
            </p>
          )}
          <div className="flex justify-end">
            <Button onClick={onClose}>Cerrar</Button>
          </div>
        </div>
      ) : !p.available ? (
        <EmptyState
          compact
          icon={<Cloud />}
          title="Cloudflare no está disponible para este dominio"
          description={p.reason || 'Conecta en Mailway → Conexiones una cuenta de Cloudflare con acceso a la zona del dominio.'}
          action={
            <Button variant="secondary" size="sm" onClick={onClose}>
              Cerrar
            </Button>
          }
        />
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-sub">
            Zona <span className="font-mono text-txt">{p.zone?.name ?? domain.domain}</span>
            {p.account ? ` · cuenta «${p.account.label}»` : ''}. Revisa los cambios antes de aplicarlos.
          </p>
          <div className="flex flex-wrap gap-1.5">
            {(['create', 'update', 'keep', 'conflict'] as const).map((k) => (
              <Chip key={k} size="sm" tone={CHANGE_LABEL[k].tone} dot>
                {CHANGE_LABEL[k].label}: {p.summary[k]}
              </Chip>
            ))}
          </div>
          {p.copia && p.copia.borrados.length > 0 && (
            <div className="rounded-lg border border-line bg-bg px-3 py-2 text-xs text-sub">
              <p>
                El último cambio reemplazó{' '}
                <span className="break-all font-mono text-txt">
                  {p.copia.borrados.map((b) => `${b.type} ${b.priority != null ? `${b.priority} ` : ''}${b.content}`).join(', ')}
                </span>
                . Mailway guarda una copia para poder volver atrás.
              </p>
              {confirmarDeshacer ? (
                <div className="mt-2 flex flex-col gap-2">
                  <p className="text-warn">
                    Se volverán a crear los registros reemplazados y se retirarán los que se crearon en su lugar. Si el MX vuelve al
                    proveedor anterior, el correo dejará de llegar a este servidor en cuanto se propague el DNS.
                  </p>
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button variant="ghost" size="sm" onClick={() => setConfirmarDeshacer(false)}>
                      Cancelar
                    </Button>
                    <Button variant="danger" size="sm" onClick={() => deshacer.mutate()} loading={deshacer.isPending}>
                      Deshacer el cambio
                    </Button>
                  </div>
                </div>
              ) : (
                <Button variant="secondary" size="sm" className="mt-2" onClick={() => setConfirmarDeshacer(true)} disabled={!canManage}>
                  <RotateCcw size={12} /> Deshacer el cambio
                </Button>
              )}
            </div>
          )}
          <div className="max-h-[45dvh] overflow-y-auto rounded-lg border border-line">
            {p.changes.map((c, i) => (
              <div key={`${c.type}-${c.name}-${i}`} className="border-b border-line/60 bg-bg px-3 py-2 text-xs last:border-b-0">
                <p className="flex flex-wrap items-center gap-2">
                  {porRegistro && c.action === 'conflict' && c.reemplazable !== false && (
                    <input
                      type="checkbox"
                      className="h-4 w-4 shrink-0 accent-acc"
                      checked={seleccion.includes(clave(c))}
                      onChange={() => alternar(clave(c))}
                      disabled={!canManage}
                      aria-label={`Reemplazar ${c.type} ${c.name}`}
                    />
                  )}
                  <Chip size="sm" tone={CHANGE_LABEL[c.action].tone} dot>
                    {CHANGE_LABEL[c.action].label}
                  </Chip>
                  <span className="font-mono font-semibold">{c.type}</span>
                  <span className="min-w-0 break-all font-mono text-sub">{c.name}</span>
                  {!c.required && <span className="text-subtle">(recomendado)</span>}
                  {c.alCambiar && <span className="text-subtle">(con el cambio de proveedor)</span>}
                  {porRegistro && c.action === 'conflict' && c.reemplazable === false && (
                    <span className="text-subtle">(no se puede reemplazar desde aquí)</span>
                  )}
                </p>
                <p className="mt-1 break-all font-mono text-txt">
                  {c.priority != null ? `${c.priority} ` : ''}
                  {c.content}
                </p>
                {c.current && (c.action === 'update' || c.action === 'conflict') && (
                  <p className="mt-0.5 break-all font-mono text-subtle">Actual: {c.current}</p>
                )}
                <p className="mt-0.5 text-subtle">{c.reason}</p>
              </div>
            ))}
          </div>
          {porRegistro && p.summary.conflict > 0 && (
            <div className="rounded-lg border border-warn/30 bg-warn/[.07] px-3 py-2 text-xs text-sub">
              <p>
                Marca en cada conflicto si se reemplaza. Mailway guarda una copia de los registros reemplazados, para poder restaurarlos. Si el
                dominio recibe actualmente correo en otro proveedor, dejará de recibirlo allí en cuanto se cambie el MX: hazlo solo al
                trasladar el correo a este servidor, y conserva el resto (autodiscover, el <span className="font-mono">mail.</span> del
                hosting) hasta terminar la importación y la reconfiguración de los dispositivos.
              </p>
              {cambioProveedor.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button variant="secondary" size="sm" onClick={() => setSeleccion(cambioProveedor)} disabled={!canManage}>
                    Hacer el cambio de proveedor
                  </Button>
                  <span>Marca solo el MX y los registros que deben crearse con él; el resto se conserva.</span>
                </div>
              )}
            </div>
          )}
          {!porRegistro && p.summary.conflict > 0 && (
            <label className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[.07] px-3 py-2 text-xs text-sub">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0 accent-acc"
                checked={replaceConflicts}
                onChange={(e) => setReplaceConflicts(e.target.checked)}
                disabled={!canManage}
              />
              <span>
                <span className="font-medium text-txt">Reemplazar registros en conflicto.</span> Los registros existentes que
                entran en conflicto (por ejemplo, otro proveedor de correo) se sustituirán. El correo que dependa de ellos dejará de
                funcionar.
              </span>
            </label>
          )}
          {!canManage && (
            <p className="text-xs text-subtle">Solo el propietario de la cuenta o un administrador puede aplicar los cambios.</p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancelar
            </Button>
            <Button onClick={() => apply.mutate()} loading={apply.isPending} disabled={!canManage || pendientes === 0}>
              Aplicar cambios
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
