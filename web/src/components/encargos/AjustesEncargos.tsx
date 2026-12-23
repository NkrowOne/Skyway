import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, KeyRound, Plus, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { ClaveEncargos, PERMISO, PermisoEncargos, ResumenEncargos } from '../../encargosweb';
import { fecha } from '../../negocio';
import { timeAgo } from '../../utils';
import { Button, ConfirmModal, CopyButton, EmptyState, ErrorState, Field, Modal, NumberInput, Section, Skeleton, StatusBadge, useToast } from '../ui';
import { EnLinea } from '../listas';

const MAX_CONSTRUCCION = 50;
const ESTADO_CLAVE: Record<ClaveEncargos['status'], { tone: 'ok' | 'neutral' | 'warn'; label: string }> = {
  active: { tone: 'ok', label: 'Activa' },
  expired: { tone: 'warn', label: 'Caducada' },
  revoked: { tone: 'neutral', label: 'Revocada' },
};

export function AjustesEncargos() {
  return (
    <div className="flex flex-col gap-5">
      <Limite />
      <Claves />
    </div>
  );
}

function Limite() {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['encargos', 'resumen'], queryFn: () => api.get<ResumenEncargos>('/encargos-web-admin/resumen') });
  const [nuevo, setNuevo] = useState<number | null>(null);
  const actual = q.data?.maxConstruccion;
  const guardar = useMutation({
    mutationFn: (maxConstruccion: number) => api.put('/encargos-web-admin/ajustes', { maxConstruccion }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['encargos', 'resumen'] });
      setNuevo(null);
      toast('Límite guardado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  return (
    <Section title="Capacidad de producción" description="Encargos en construcción al mismo tiempo. Los bloqueados no cuentan.">
      {q.isError ? (
        <ErrorState compact title="No se ha podido cargar el límite" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : actual === undefined ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-10 w-40" />
        </div>
      ) : (
        <form
          className="flex flex-wrap items-end gap-3 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (nuevo !== null) guardar.mutate(nuevo);
          }}
        >
          <Field label="Máximo de encargos">
            <NumberInput className="input w-28" min={1} max={MAX_CONSTRUCCION} value={nuevo ?? actual} emptyValue={1} onChange={(n) => setNuevo(Math.min(MAX_CONSTRUCCION, Math.max(1, Math.round(n))))} />
          </Field>
          <Button type="submit" loading={guardar.isPending} disabled={nuevo === null || nuevo === actual}>
            Guardar
          </Button>
        </form>
      )}
    </Section>
  );
}

/** Claves `ske_` de los agentes que construyen y revisan. Ninguna aprueba ni ve al cliente. */
function Claves() {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['encargos', 'claves'], queryFn: () => api.get<{ keys: ClaveEncargos[] }>('/encargos-web-admin/keys') });
  const [creando, setCreando] = useState(false);
  const [nombre, setNombre] = useState('');
  const [dias, setDias] = useState('90');
  const [permisos, setPermisos] = useState<PermisoEncargos[]>([]);
  const [nueva, setNueva] = useState<string | null>(null);
  const [revocando, setRevocando] = useState<ClaveEncargos | null>(null);
  const refrescar = () => qc.invalidateQueries({ queryKey: ['encargos', 'claves'] });

  const crear = useMutation({
    mutationFn: () => api.post<{ secret: string }>('/encargos-web-admin/keys', { name: nombre.trim(), dias: Number(dias), permisos }),
    onSuccess: (r) => {
      setCreando(false);
      setNombre('');
      setPermisos([]);
      setNueva(r.secret);
      void refrescar();
    },
  });
  const revocar = useMutation({
    mutationFn: (id: string) => api.del(`/encargos-web-admin/keys/${id}`),
    onSuccess: () => {
      setRevocando(null);
      toast('Clave revocada', 'ok');
      void refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const valida = nombre.trim() !== '' && permisos.length > 0 && /^\d+$/.test(dias) && Number(dias) >= 1 && Number(dias) <= 365;
  const keys = q.data?.keys ?? [];

  return (
    <Section
      title="Claves de los equipos"
      description="Para los agentes que construyen y revisan los encargos. No dan acceso a los datos del cliente ni permiten aprobar una publicación."
      actions={
        <Button size="sm" onClick={() => setCreando(true)}>
          <Plus size={13} /> Crear clave
        </Button>
      }
    >
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar las claves" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : q.isLoading ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-10 w-full" />
        </div>
      ) : keys.length === 0 ? (
        <EmptyState compact icon={<KeyRound />} title="No hay claves de encargos" description="Crea una clave por equipo, con los permisos necesarios." />
      ) : (
        <ul className="divide-y divide-line">
          {keys.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="min-w-0 break-words font-medium">{k.name}</span>
                  <span className="font-mono text-xs text-subtle">{k.prefix}…</span>
                  <StatusBadge tone={ESTADO_CLAVE[k.status].tone} label={ESTADO_CLAVE[k.status].label} />
                </p>
                <p className="text-xs text-subtle">{k.permisos.map((p) => PERMISO[p]).join(', ')}</p>
                <p className="text-xs text-subtle">
                  <EnLinea datos={[`Caduca el ${fecha(k.expiresAt)}`, k.lastUsedAt ? `último uso ${timeAgo(k.lastUsedAt)}` : 'sin usar todavía']} />
                </p>
              </div>
              {k.status === 'active' && (
                <Button size="sm" variant="danger" onClick={() => setRevocando(k)}>
                  <Trash2 size={13} /> Revocar
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      <Modal open={creando} onClose={() => setCreando(false)} title="Crear clave de encargos">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (valida) crear.mutate();
          }}
        >
          <Field label="Nombre" hint="Por ejemplo: «Calidad».">
            <input className="input" value={nombre} onChange={(e) => setNombre(e.target.value)} maxLength={80} />
          </Field>
          <Field label="Días de validez" hint="Entre 1 y 365.">
            <input className="input" inputMode="numeric" value={dias} onChange={(e) => setDias(e.target.value)} maxLength={3} />
          </Field>
          <fieldset>
            <legend className="text-sm">Permisos</legend>
            <p className="mb-2 text-xs text-subtle">Selecciona solo los permisos necesarios para el equipo.</p>
            <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
              {(Object.keys(PERMISO) as PermisoEncargos[]).map((p) => (
                <label key={p} className="flex min-h-9 items-center gap-2 text-sm">
                  <input type="checkbox" checked={permisos.includes(p)} onChange={(e) => setPermisos((x) => (e.target.checked ? [...x, p] : x.filter((y) => y !== p)))} />
                  {PERMISO[p]}
                </label>
              ))}
            </div>
          </fieldset>
          {crear.isError && (
            <p role="alert" className="text-sm text-err">
              {(crear.error as Error).message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setCreando(false)}>
              Cancelar
            </Button>
            <Button type="submit" loading={crear.isPending} disabled={!valida}>
              Crear clave
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={!!nueva} onClose={() => setNueva(null)} title="Clave de encargos creada">
        {nueva && (
          <div className="flex flex-col gap-3">
            <p className="flex items-start gap-2 text-sm text-txt">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              Copia la clave ahora y guárdala en los ajustes del entorno del equipo. No volverá a aparecer.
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
        title="Revocar clave de encargos"
        message={`La clave «${revocando?.name ?? ''}» dejará de funcionar inmediatamente. El equipo que la usa no podrá consultar ni actualizar encargos.`}
        confirmLabel="Revocar"
        loading={revocar.isPending}
      />
    </Section>
  );
}
