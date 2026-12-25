import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, Circle, ExternalLink, XCircle } from 'lucide-react';
import { api } from '../../api';
import { CONTROL, ETAPA, EtapaEncargo, FichaEncargo, RASGO, TIPO, detalleEvento, faltaParaPublicar, puedeAprobar, reserva, tituloEvento, versionCorta } from '../../encargosweb';
import { fecha, fechaHora } from '../../negocio';
import { Button, ConfirmModal, CopyButton, ErrorState, Field, Modal, Skeleton, StatusBadge, useToast } from '../ui';

type Motivo = { titulo: string; boton: string; explicacion: string; enviar: (motivo: string) => Promise<unknown> };

/** Un «sí» o un control: superado, no superado o pendiente. */
function Paso({ estado, titulo, detalle }: { estado: 'ok' | 'mal' | 'pendiente'; titulo: string; detalle?: string | null }) {
  const Icono = estado === 'ok' ? CheckCircle2 : estado === 'mal' ? XCircle : Circle;
  return (
    <li className="flex items-start gap-2.5 py-1.5">
      <Icono size={16} className={`mt-0.5 shrink-0 ${estado === 'ok' ? 'text-ok' : estado === 'mal' ? 'text-err' : 'text-subtle'}`} aria-hidden />
      <span className="min-w-0">
        <span className="text-sm">{titulo}</span>
        <span className="sr-only">: {estado === 'ok' ? 'superado' : estado === 'mal' ? 'no superado' : 'pendiente'}</span>
        {detalle && <span className="block break-words text-xs text-subtle">{detalle}</span>}
      </span>
    </li>
  );
}

export function DetalleEncargo({ id, onVolver, mostrarVolver }: { id: string; onVolver: () => void; mostrarVolver: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [aprobando, setAprobando] = useState(false);
  const [motivo, setMotivo] = useState<Motivo | null>(null);
  const [texto, setTexto] = useState('');
  const ruta = `/encargos-web/${encodeURIComponent(id)}`;

  const q = useQuery({ queryKey: ['encargos', 'ficha', id], queryFn: () => api.get<{ encargo: FichaEncargo }>(ruta), refetchInterval: 30_000 });
  const e = q.data?.encargo;

  /** Un cambio del encargo: se vuelve a leer siempre, también si falla (otra sesión pudo cambiarlo antes). */
  const cambio = useMutation({
    mutationFn: ({ hacer }: { hacer: () => Promise<unknown>; hecho: string }) => hacer(),
    onSuccess: (_r, { hecho }) => {
      setAprobando(false);
      setMotivo(null);
      setTexto('');
      toast(hecho, 'ok');
    },
    onError: (err: Error) => {
      setAprobando(false);
      toast(err.message, 'err');
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['encargos'] });
      void qc.invalidateQueries({ queryKey: ['pendientes'] });
    },
  });

  if (q.isLoading)
    return (
      <section className="card flex flex-col gap-3 p-5" aria-busy>
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-40" />
      </section>
    );
  if (!e)
    return (
      <section className="card">
        <ErrorState title="No se ha podido cargar el encargo" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      </section>
    );

  const abierto = e.etapa !== 'entregado' && e.etapa !== 'cancelado';
  const falta = faltaParaPublicar(e);
  const pasar = (a: EtapaEncargo) => {
    if (a !== 'construccion' || e.etapa === 'ficha') {
      cambio.mutate({ hacer: () => api.post(`${ruta}/etapa`, { a }), hecho: `Etapa actual: ${ETAPA[a].label}` });
      return;
    }
    setMotivo({
      titulo: 'Devolver a construcción',
      boton: 'Devolver',
      explicacion: 'El equipo corrige la web y los controles se repiten con la versión nueva. El cliente tendrá que dar otra vez su conformidad.',
      enviar: (m) => api.post(`${ruta}/etapa`, { a, motivo: m }),
    });
  };

  return (
    <section className="card min-w-0 self-start">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          {mostrarVolver && (
            <button type="button" onClick={onVolver} className="mb-2 inline-flex min-h-9 items-center gap-1 text-xs text-sub hover:text-txt">
              <ArrowLeft size={13} /> Volver a los encargos
            </button>
          )}
          <h2 className="break-words text-base font-semibold">{e.titulo}</h2>
          <p className="mt-0.5 text-xs text-sub">
            {TIPO[e.tipo]}
            {e.presupuesto && (
              <>
                {' · '}
                {e.presupuesto.cliente}
                {' · '}
                <Link className="underline-offset-2 hover:underline" to={`/quotes/${encodeURIComponent(e.presupuesto.id)}`}>
                  {e.presupuesto.numero}
                </Link>
                {e.presupuesto.cobrado ? ` · cobrado el ${fecha(e.presupuesto.cobrado)}` : ' · sin cobrar'}
              </>
            )}
          </p>
        </div>
        <StatusBadge tone={e.bloqueo ? 'err' : ETAPA[e.etapa].tone} label={e.bloqueo ? 'Bloqueado' : ETAPA[e.etapa].label} />
      </div>

      {e.bloqueo && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-warn/[.07] px-5 py-3">
          <p className="min-w-0 break-words text-sm text-warn">Motivo del bloqueo: {e.bloqueo}</p>
          <Button size="sm" variant="secondary" loading={cambio.isPending} onClick={() => cambio.mutate({ hacer: () => api.del(`${ruta}/bloqueo`), hecho: 'Bloqueo retirado' })}>
            Retirar el bloqueo
          </Button>
        </div>
      )}

      <div className="border-b border-line px-5 py-4">
        <h3 className="text-sm font-semibold">Versión de prueba</h3>
        {e.commit ? (
          <>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-subtle">
              <span className="min-w-0 break-all">{e.repositorio}</span>
              <span className="font-mono">{versionCorta(e.commit)}</span>
              <CopyButton value={e.commit} title="Copiar el identificador de la versión" />
            </p>
            {e.urlPrueba && (
              <a className="mt-2 inline-flex min-h-9 max-w-full items-center gap-1.5 text-sm font-medium text-acc-soft hover:underline" href={e.urlPrueba} target="_blank" rel="noopener noreferrer">
                <span className="min-w-0 truncate">Abrir la web de prueba</span> <ExternalLink size={13} className="shrink-0" aria-hidden />
              </a>
            )}
          </>
        ) : (
          <p className="mt-1 text-sm text-sub">El equipo todavía no ha anotado ninguna versión.</p>
        )}
      </div>

      <div className="border-b border-line px-5 py-4">
        <h3 className="text-sm font-semibold">Requisitos de publicación</h3>
        {falta && <p className="mt-0.5 text-xs text-subtle">{falta}</p>}
        <ul className="mt-2">
          {e.controlesExigidos.map((c) => {
            const r = e.controles.find((x) => x.control === c);
            return <Paso key={c} estado={!r ? 'pendiente' : r.superado ? 'ok' : 'mal'} titulo={CONTROL[c]} detalle={r && [fecha(r.fecha), r.nota].filter(Boolean).join(' · ')} />;
          })}
          <Paso
            estado={e.conformidad ? 'ok' : 'pendiente'}
            titulo="Conformidad del cliente"
            detalle={
              e.conformidad && e.conformidadDe
                ? `${e.conformidadDe.persona}, el ${fechaHora(e.conformidadDe.fecha)}`
                : e.conformidadDe
                  ? `Registrada para la versión anterior (${versionCorta(e.conformidadDe.commit)})`
                  : 'El cliente la registra en su Área de clientes.'
            }
          />
          <Paso
            estado={e.aprobacion ? 'ok' : 'pendiente'}
            titulo="Aprobación de Nubimio"
            detalle={e.aprobacion && e.aprobacionDe ? `${e.aprobacionDe.persona}, el ${fechaHora(e.aprobacionDe.fecha)}` : null}
          />
        </ul>
        {puedeAprobar(e) && (
          <div className="mt-3">
            <Button onClick={() => setAprobando(true)}>Aprobar la publicación</Button>
          </div>
        )}
      </div>

      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 border-b border-line px-5 py-4 text-sm sm:grid-cols-2">
        {[
          ['Equipo', reserva(e)],
          ['Características', e.rasgos.map((r) => RASGO[r]).join(', ') || 'Ninguna'],
          ['Tiempo dedicado', `${e.minutos.agente} min de agentes y ${e.minutos.persona} min de personas`],
          ['Devoluciones a construcción', String(e.devoluciones)],
        ].map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className="text-xs text-subtle">{k}</dt>
            <dd className="break-words">{v}</dd>
          </div>
        ))}
      </dl>

      {abierto && (
        <div className="flex flex-wrap gap-2 border-b border-line px-5 py-4">
          {e.pasos.map((a) => (
            <Button key={a} size="sm" variant="secondary" loading={cambio.isPending} onClick={() => pasar(a)}>
              {a === 'construccion' && e.etapa !== 'ficha' ? 'Devolver a construcción' : `Pasar a ${ETAPA[a].label.toLowerCase()}`}
            </Button>
          ))}
          <Button
            size="sm"
            variant="danger"
            onClick={() =>
              setMotivo({
                titulo: 'Cancelar el encargo',
                boton: 'Cancelar el encargo',
                explicacion: 'La cancelación es definitiva: no es posible volver a abrir el encargo. El presupuesto y su cobro no cambian.',
                enviar: (m) => api.post(`${ruta}/cancelar`, { motivo: m }),
              })
            }
          >
            Cancelar el encargo
          </Button>
        </div>
      )}

      <details className="px-5 py-4">
        <summary className="cursor-pointer text-sm font-semibold">Historial</summary>
        <ol className="mt-3 flex flex-col gap-2.5">
          {e.eventos.map((v, i) => (
            <li key={`${v.fecha}-${i}`} className="text-sm">
              {tituloEvento(v)}
              <span className="block break-words text-xs text-subtle">{[fechaHora(v.fecha), v.actor, detalleEvento(v)].filter(Boolean).join(' · ')}</span>
            </li>
          ))}
        </ol>
      </details>

      <ConfirmModal
        open={aprobando}
        onClose={() => setAprobando(false)}
        onConfirm={() => cambio.mutate({ hacer: () => api.post(`${ruta}/aprobacion`, { commit: e.commit }), hecho: 'Publicación aprobada' })}
        title="Aprobar la publicación"
        message={`Vas a aprobar la versión ${versionCorta(e.commit ?? '')} de «${e.titulo}». ${
          e.conformidad ? 'El cliente ya ha dado su conformidad: el equipo puede publicarla en su dominio.' : 'La publicación necesita también la conformidad del cliente.'
        } Al entregarla se prepara la factura del resto y empiezan las cuotas. Una versión posterior necesita otra aprobación.`}
        confirmLabel="Aprobar"
        confirmVariant="primary"
        loading={cambio.isPending}
      />

      <Modal open={!!motivo} onClose={() => setMotivo(null)} title={motivo?.titulo ?? ''}>
        {motivo && (
          <form
            className="flex flex-col gap-4"
            onSubmit={(ev) => {
              ev.preventDefault();
              if (texto.trim()) cambio.mutate({ hacer: () => motivo.enviar(texto.trim()), hecho: 'Encargo actualizado' });
            }}
          >
            <p className="text-sm text-sub">{motivo.explicacion}</p>
            <Field label="Motivo" hint="Visible para los equipos. Sin datos personales.">
              <textarea className="input min-h-20" value={texto} onChange={(ev) => setTexto(ev.target.value)} maxLength={300} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setMotivo(null)}>
                Volver
              </Button>
              <Button type="submit" variant="danger" loading={cambio.isPending} disabled={!texto.trim()}>
                {motivo.boton}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </section>
  );
}
