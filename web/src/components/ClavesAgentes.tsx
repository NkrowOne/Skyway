import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, KeyRound, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { fecha } from '../negocio';
import { timeAgo } from '../utils';
import { Button, ConfirmModal, CopyButton, EmptyState, ErrorState, Field, Modal, Skeleton, StatusBadge, useToast } from './ui';
import { EnLinea } from './listas';

/*
 * Claves `ska_` de los agentes que operan la plataforma (docs/AGENTES.md): se
 * crean y se revocan aquí, y aquí se ve qué sigue usando el token anterior, que
 * es lo que falta por cambiar antes de revocarlo.
 */

interface ClaveAgentes {
  id: string;
  name: string;
  prefix: string;
  perfil?: Perfil;
  status: 'active' | 'expired' | 'revoked';
  projectId: string | null;
  dominio: string | null;
  expiresAt: number;
  lastUsedAt: number | null;
}

type Perfil = 'operacion' | 'consulta';
type Clase = 'nadie' | 'propias' | 'clientes' | 'correo' | 'captacion' | 'encargos';

interface DatosAgentes {
  keys: ClaveAgentes[];
  dias: number;
  proyectos: { id: string; nombre: string; webs: number; dominio: string | null }[];
  rutas: { ruta: string; clase: Clase }[];
  rutasConsulta?: { ruta: string; clase: Clase }[];
  convivenciaDias: number;
  tokens: { id: string; nombre: string; prefijo: string; caduca: number | null; ultimoUso: number | null }[];
  usoDeTokens: { token: string; ruta: string; ultima: number }[];
}

const ESTADO: Record<ClaveAgentes['status'], { tone: 'ok' | 'neutral' | 'warn'; label: string }> = {
  active: { tone: 'ok', label: 'Activa' },
  expired: { tone: 'neutral', label: 'Caducada' },
  revoked: { tone: 'neutral', label: 'Revocada' },
};

const CLASE: Record<Clase, { titulo: string; detalle: string }> = {
  nadie: { titulo: 'Sin datos de clientes', detalle: 'Estado del servidor, métricas, copias, ajustes, planes, catálogo, órdenes del servidor y vídeos para redes sociales.' },
  propias: { titulo: 'Webs propias', detalle: 'Crear, publicar, detener y eliminar webs del proyecto elegido, en su dominio.' },
  clientes: { titulo: 'Servicios y documentos de clientes', detalle: 'Códigos, estados, fechas e importes. Desplegar la rama configurada, volver a una versión anterior y reiniciar.' },
  correo: { titulo: 'Correo y solicitudes de cambio', detalle: 'Correo propio y material de los cambios; no abre los buzones de los clientes.' },
  captacion: { titulo: 'Captación', detalle: 'Los negocios a los que se escribe, las bajas (solo añadirlas y consultarlas) y un resumen sin datos personales de lo que contestan.' },
  encargos: { titulo: 'Encargos web', detalle: 'Avanzar las etapas y anotar los controles, sin ver al cliente. No aprueba publicaciones ni anota los controles de Ciberseguridad y Legal.' },
};

export default function ClavesAgentes() {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['claves-agentes'], queryFn: () => api.get<DatosAgentes>('/agentes-admin/keys') });
  const [creando, setCreando] = useState(false);
  const [nueva, setNueva] = useState<string | null>(null);
  const [revocando, setRevocando] = useState<ClaveAgentes | null>(null);
  const refrescar = () => qc.invalidateQueries({ queryKey: ['claves-agentes'] });

  const revocar = useMutation({
    mutationFn: (id: string) => api.del(`/agentes-admin/keys/${id}`),
    onSuccess: () => {
      setRevocando(null);
      toast('Clave revocada', 'ok');
      void refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (q.isError) return <ErrorState compact title="No se han podido cargar las claves" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />;
  if (!q.data) {
    return (
      <div aria-busy>
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  const { keys, dias, proyectos, rutas, usoDeTokens } = q.data;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        {keys.length === 0 ? (
          <EmptyState compact icon={<KeyRound />} title="No hay claves de agentes" description={`Cada clave caduca a los ${dias} días.`} />
        ) : (
          <ul className="divide-y divide-line rounded-lg border border-line">
            {keys.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="min-w-0 break-words font-medium">{k.name}</span>
                    <span className="font-mono text-xs text-subtle">{k.prefix}…</span>
                    <StatusBadge tone={ESTADO[k.status].tone} label={ESTADO[k.status].label} />
                    <StatusBadge tone="neutral" label={k.perfil === 'consulta' ? 'Solo consulta' : 'Operación'} />
                  </p>
                  <p className="break-words text-xs text-subtle">
                    {k.perfil === 'consulta' ? `${q.data?.rutasConsulta?.length ?? 0} consultas autorizadas; sin escritura` : k.projectId
                      ? `Webs: ${proyectos.find((p) => p.id === k.projectId)?.nombre ?? 'proyecto no disponible'} (${k.dominio})`
                      : 'Sin proyecto de webs'}
                  </p>
                  <p className="text-xs text-subtle">
                    <EnLinea datos={[`Caduca el ${fecha(k.expiresAt)}`, k.lastUsedAt ? `último uso: ${timeAgo(k.lastUsedAt)}` : 'sin uso']} />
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
        <div>
          <Button size="sm" onClick={() => setCreando(true)}>
            <Plus size={13} /> Crear clave
          </Button>
        </div>
      </div>

      <details className="group text-sm">
        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 font-medium">
          <ChevronDown size={14} className="shrink-0 transition-transform duration-200 ease-out group-open:rotate-180" aria-hidden />
          Accesos del perfil de operación
        </summary>
        <div className="mt-2 flex flex-col gap-4">
          {(Object.keys(CLASE) as Clase[]).map((c) => (
            <div key={c}>
              <p className="font-medium">{CLASE[c].titulo}</p>
              <p className="text-xs text-subtle">{CLASE[c].detalle}</p>
              <ul className="mt-1.5 flex flex-col gap-0.5">
                {rutas
                  .filter((r) => r.clase === c)
                  .map((r) => (
                    <li key={r.ruta} className="break-all font-mono text-xs text-subtle">
                      {r.ruta}
                    </li>
                  ))}
              </ul>
            </div>
          ))}
        </div>
      </details>

      {q.data.rutasConsulta && (
        <details className="group text-sm">
          <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 font-medium">
            <ChevronDown size={14} className="shrink-0 transition-transform duration-200 ease-out group-open:rotate-180" aria-hidden />
            Accesos del perfil de solo consulta
          </summary>
          <p className="text-xs text-subtle">Solo los GET de esta lista cerrada. Sin operaciones, registros de despliegue, cuerpos de correo, imágenes o secretos.</p>
          <ul className="mt-1.5 flex flex-col gap-0.5">
            {q.data.rutasConsulta.map((r) => <li key={r.ruta} className="break-all font-mono text-xs text-subtle">{r.ruta}</li>)}
          </ul>
        </details>
      )}

      {usoDeTokens.length > 0 && (
        <div>
          <h3 className="text-sm font-medium">Accesos con un token de administrador en los últimos 7 días</h3>
          <p className="text-xs text-subtle">Estas rutas dejarán de funcionar para los agentes cuando caduque o se revoque su token anterior.</p>
          <ul className="mt-2 divide-y divide-line rounded-lg border border-line">
            {usoDeTokens.map((r) => (
              <li key={`${r.token} ${r.ruta}`} className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-1.5 text-xs">
                <span className="min-w-0 break-all font-mono">{r.ruta}</span>
                <span className="text-subtle">
                  {r.token} · {timeAgo(r.ultima)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {creando && (
        <CrearClave
          datos={q.data}
          onClose={() => setCreando(false)}
          onCreada={(secreto) => {
            setCreando(false);
            setNueva(secreto);
            void refrescar();
          }}
        />
      )}

      <Modal open={!!nueva} onClose={() => setNueva(null)} title="Clave de agentes creada">
        {nueva && (
          <div className="flex flex-col gap-3">
            <p className="flex items-start gap-2 text-sm text-txt">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              Copia la clave ahora y guárdala en los secretos del entorno de los agentes, nunca en un chat. No volverá a aparecer.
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
        title="Revocar clave de agentes"
        message={`La clave «${revocando?.name ?? ''}» dejará de funcionar inmediatamente. Los agentes que la usan no podrán publicar, desplegar ni consultar el estado de la plataforma.`}
        confirmLabel="Revocar"
        loading={revocar.isPending}
      />
    </div>
  );
}

function CrearClave({
  datos: { proyectos, dias, tokens, convivenciaDias, rutasConsulta },
  onClose,
  onCreada,
}: {
  datos: DatosAgentes;
  onClose: () => void;
  onCreada: (secreto: string) => void;
}) {
  // Con webs ya publicadas, el proyecto y su dominio vienen propuestos.
  const propuesto = proyectos.find((p) => p.webs > 0 && p.dominio) ?? null;
  const [nombre, setNombre] = useState('Agentes');
  const [perfil, setPerfil] = useState<Perfil>('operacion');
  const [proyecto, setProyecto] = useState(propuesto?.id ?? '');
  const [dominio, setDominio] = useState(propuesto?.dominio ?? '');
  // Con varios tokens no se propone ninguno: uno puede ser de otra herramienta.
  const [sustituye, setSustituye] = useState(tokens.length === 1 ? tokens[0].id : '');
  const crear = useMutation({
    mutationFn: async () => {
      const r = await api.post<{ secret: string; key: ClaveAgentes }>('/agentes-admin/keys', { name: nombre.trim(), perfil, projectId: perfil === 'operacion' ? proyecto || null : null, dominio: perfil === 'operacion' && proyecto ? dominio.trim() : null, sustituye: perfil === 'operacion' ? sustituye || null : null });
      // Si una versión anterior ignoró el perfil pedido, nunca se entrega al
      // operador una credencial más amplia. Se revoca solo la recién creada.
      if (perfil === 'consulta' && r.key?.perfil !== 'consulta') {
        if (r.key?.id) await api.del(`/agentes-admin/keys/${r.key.id}`);
        throw new Error('Skyway no ha confirmado el perfil de solo consulta. No se entrega la clave.');
      }
      return r;
    },
    onSuccess: (r) => onCreada(r.secret),
  });
  const valida = nombre.trim() !== '' && (perfil === 'consulta' || !proyecto || dominio.trim() !== '');

  return (
    <Modal open onClose={onClose} title="Crear clave de agentes">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (valida) crear.mutate();
        }}
      >
        <Field label="Nombre" hint={`Aparece en la actividad. La clave caduca a los ${dias} días.`}>
          <input className="input" value={nombre} onChange={(e) => setNombre(e.target.value)} maxLength={80} />
        </Field>
        {rutasConsulta && <Field label="Perfil de acceso" hint="Para conectar una integración que solo debe observar, elige Solo consulta. No permite cambiar nada de la plataforma.">
          <select className="input" value={perfil} onChange={(e) => setPerfil(e.target.value as Perfil)}>
            <option value="operacion">Operación (acceso anterior)</option>
            <option value="consulta">Solo consulta</option>
          </select>
        </Field>}
        {perfil === 'operacion' && <Field label="Proyecto de webs" hint="Solo figuran los proyectos sin cuenta de cliente cuyo contenido son webs subidas.">
          <select
            className="input"
            value={proyecto}
            onChange={(e) => {
              setProyecto(e.target.value);
              setDominio(proyectos.find((p) => p.id === e.target.value)?.dominio ?? '');
            }}
          >
            <option value="">Ninguno</option>
            {proyectos.map((p) => (
              <option key={p.id} value={p.id}>
                {p.nombre} ({p.webs === 1 ? '1 web' : `${p.webs} webs`})
              </option>
            ))}
          </select>
        </Field>}
        {perfil === 'operacion' && proyecto && (
          <Field label="Dominio de las webs" hint="Las webs nuevas serán subdominios de este dominio.">
            <input className="input" value={dominio} onChange={(e) => setDominio(e.target.value)} maxLength={190} autoCapitalize="none" spellCheck={false} />
          </Field>
        )}
        {perfil === 'operacion' && tokens.length > 0 && (
          <Field label="Token anterior que sustituye" hint={`El token elegido caducará en ${convivenciaDias} días. Mientras tanto funcionan los dos.`}>
            <select className="input" value={sustituye} onChange={(e) => setSustituye(e.target.value)}>
              <option value="">Ninguno</option>
              {tokens.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.nombre} ({t.prefijo}…{t.ultimoUso ? `, último uso: ${timeAgo(t.ultimoUso)}` : ', sin uso'})
                </option>
              ))}
            </select>
          </Field>
        )}
        {crear.isError && (
          <p role="alert" className="text-sm text-err">
            {(crear.error as Error).message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="submit" loading={crear.isPending} disabled={!valida}>
            Crear clave
          </Button>
        </div>
      </form>
    </Modal>
  );
}
