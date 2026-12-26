import { useState } from 'react';
import type { EstadoOfertas } from '../../types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { Check, Circle, Download } from 'lucide-react';
import { api } from '../../api';
import { ESTADO_OFERTAS, EstadoDatos, Exportacion, Supresion, Via, accionRecepcion, avisoArchivados, ayudaDeLaFecha, diaMadrid, efectosDeAnular, efectosDeLaRecepcion, efectosDelFin, fechaInicial, hayServicios, pasosDe, pideDireccion, pideRenuncia, queQueda, textoBorradoReal, textoFin, textoOfertas, textoStripe, viasPosibles } from '../../datosCliente';
import { fmtBytes, fmtDate, fmtDateTime } from '../../utils';
import { Button, ErrorState, Field, Modal, Section, Skeleton, StatusBadge, useToast } from '../ui';

/*
  Copia, fin del contrato y supresión de los datos (RGPD), en el orden en que
  se hacen. Solo administración con la sesión del navegador. Terminar y
  suprimir piden escribir el nombre de la cuenta: suprimir no se puede deshacer.
*/

const ESTADO_COPIA = {
  preparando: { tone: 'info', label: 'Preparándose' },
  lista: { tone: 'ok', label: 'Lista' },
  error: { tone: 'err', label: 'Con errores' },
  caducada: { tone: 'neutral', label: 'Caducada' },
} as const;

export function DatosTab({ workspaceId, nombre, ofertas, onChanged }: { workspaceId: string; nombre: string; ofertas: EstadoOfertas; onChanged: () => void }) {
  const estado = useQuery({
    queryKey: ['supresion', workspaceId],
    queryFn: () => api.get<EstadoDatos>(`/workspaces/${workspaceId}/supresion`),
  });
  if (estado.isLoading) return <Skeleton className="h-64 w-full" />;
  if (estado.isError || !estado.data) {
    return (
      <div className="card">
        <ErrorState title="No se ha podido cargar el estado de los datos" error={estado.error} onRetry={() => estado.refetch()} retrying={estado.isFetching} />
      </div>
    );
  }
  const e = estado.data;
  return (
    <div className="flex flex-col gap-5">
      {!e.supresion && <Ofertas workspaceId={workspaceId} ofertas={ofertas} onChanged={onChanged} />}
      {!e.supresion && <Copias workspaceId={workspaceId} />}
      {!e.supresion && <FinContrato workspaceId={workspaceId} nombre={nombre} estado={e} onChanged={onChanged} />}
      <SupresionDatos workspaceId={workspaceId} nombre={nombre} estado={e} onChanged={onChanged} />
    </div>
  );
}

/** «Sin ofertas»: solo cambia a petición del cliente, y queda anotado cómo lo pidió. */
function Ofertas({ workspaceId, ofertas, onChanged }: { workspaceId: string; ofertas: EstadoOfertas; onChanged: () => void }) {
  const toast = useToast();
  const [abierto, setAbierto] = useState(false);
  const [peticion, setPeticion] = useState('');
  const bloquear = ofertas.state !== 'sin_ofertas';
  const cerrar = () => {
    setAbierto(false);
    setPeticion('');
  };
  const cambiar = useMutation({
    mutationFn: () => api.put(`/workspaces/${workspaceId}/offers`, { rejected: bloquear, request: peticion.trim() }),
    onSuccess: () => {
      cerrar();
      toast('Petición del cliente guardada', 'ok');
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const titulo = bloquear ? 'Bloquear ofertas' : 'Permitir ofertas';
  return (
    <Section title="Ofertas de otros servicios" description="No afecta a los correos del servicio: facturas, avisos y renovaciones.">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-sub">
          <StatusBadge tone={ESTADO_OFERTAS[ofertas.state].tone} label={ESTADO_OFERTAS[ofertas.state].label} />
          <span>{textoOfertas(ofertas)}</span>
        </div>
        <Button size="sm" variant="secondary" onClick={() => setAbierto(true)}>
          {titulo}
        </Button>
      </div>
      <Modal open={abierto} onClose={cerrar} title={titulo}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(ev) => {
            ev.preventDefault();
            cambiar.mutate();
          }}
        >
          <p className="text-sm text-sub">Este cambio requiere una petición del cliente.</p>
          <Field label="Petición del cliente" hint="Fecha y vía, por ejemplo: correo del 5 de enero. Sin datos personales.">
            <input className="input" value={peticion} onChange={(ev) => setPeticion(ev.target.value)} maxLength={200} required minLength={5} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={cerrar}>
              Cancelar
            </Button>
            <Button type="submit" loading={cambiar.isPending} disabled={peticion.trim().length < 5}>
              Guardar
            </Button>
          </div>
        </form>
      </Modal>
    </Section>
  );
}

function Copias({ workspaceId }: { workspaceId: string }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const clave = ['exportaciones', workspaceId];
  const q = useQuery({
    queryKey: clave,
    queryFn: () => api.get<{ exportaciones: Exportacion[] }>(`/workspaces/${workspaceId}/exportaciones`),
    refetchInterval: (consulta) => (consulta.state.data?.exportaciones.some((x) => x.estado === 'preparando') ? 5_000 : false),
  });
  const pedir = useMutation({
    mutationFn: () => api.post(`/workspaces/${workspaceId}/exportaciones`, {}),
    onSuccess: () => {
      toast('Se está preparando la copia', 'ok');
      queryClient.invalidateQueries({ queryKey: clave });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const lista = q.data?.exportaciones ?? [];
  return (
    <Section
      title="Copia de los datos"
      description="Un ZIP con los datos de la cuenta. El cliente también puede solicitarlo en su Área de clientes."
      actions={
        <Button size="sm" variant="secondary" onClick={() => pedir.mutate()} loading={pedir.isPending} disabled={lista.some((x) => x.estado === 'preparando')}>
          Preparar copia
        </Button>
      }
    >
      {q.isLoading ? (
        <Skeleton className="m-4 h-10" />
      ) : q.isError ? (
        <ErrorState compact title="No se han podido cargar las copias" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : lista.length === 0 ? (
        <p className="px-4 py-3 text-sm text-sub">Aún no hay copias.</p>
      ) : (
        <ul className="divide-y divide-line">
          {lista.map((x) => (
            <li key={x.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
              <span className="text-txt">{fmtDateTime(x.pedidaEn)}</span>
              <StatusBadge tone={ESTADO_COPIA[x.estado].tone} label={ESTADO_COPIA[x.estado].label} pulse={x.estado === 'preparando'} />
              {x.estado === 'error' && x.motivo && <span className="text-xs text-subtle">{x.motivo}</span>}
              {x.estado === 'lista' && (
                <span className="ml-auto flex items-center gap-3 text-xs text-subtle">
                  {x.caduca !== null && `Hasta el ${fmtDate(x.caduca)}`}
                  <a
                    href={`/api/workspaces/${workspaceId}/exportaciones/${x.id}/descarga`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface2 px-3 py-1.5 font-semibold text-txt hover:border-line2 hover:bg-surface3"
                  >
                    <Download size={13} aria-hidden /> Descargar{x.bytes ? ` (${fmtBytes(x.bytes)})` : ''}
                  </a>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

type AccionFin = 'terminar' | 'retirar' | 'avisar' | 'anular' | 'cerrar' | 'abrir';

const ACCION_FIN: Record<AccionFin, { boton: string; peligro: boolean }> = {
  terminar: { boton: 'Terminar el contrato', peligro: true },
  retirar: { boton: 'Retirar los servicios', peligro: true },
  avisar: { boton: 'Enviar el aviso', peligro: false },
  anular: { boton: 'Anular el fin del contrato', peligro: false },
  cerrar: { boton: 'Cerrar la recepción de correo', peligro: false },
  abrir: { boton: 'Abrir la recepción de correo', peligro: false },
};

function FinContrato({ workspaceId, nombre, estado, onChanged }: { workspaceId: string; nombre: string; estado: EstadoDatos; onChanged: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [abierta, setAbierta] = useState<AccionFin | null>(null);
  const [dia, setDia] = useState('');
  const [correo, setCorreo] = useState('');
  const [viaAviso, setViaAviso] = useState('');
  const [peticion, setPeticion] = useState('');
  const cerrar = () => setAbierta(null);
  const abrir = (a: AccionFin) => {
    setDia(a === 'terminar' ? fechaInicial(estado) : '');
    setPeticion('');
    setCorreo(estado.aviso?.elegida ?? (estado.aviso?.buzonPropio ? (estado.aviso.correo ?? '') : ''));
    setViaAviso('');
    setAbierta(a);
  };
  const hecho = (texto: string) => {
    cerrar();
    toast(texto, 'ok');
    queryClient.invalidateQueries({ queryKey: ['supresion', workspaceId] });
    onChanged();
  };
  const terminar = useMutation({
    mutationFn: (confirm: string) =>
      api.post<{ finAt: number; avisado: boolean; previsto: boolean }>(`/workspaces/${workspaceId}/fin-contrato`, {
        confirm,
        date: abierta === 'terminar' && dia ? dia : null,
        ...(conDireccion && correo.trim() ? { noticeEmail: correo.trim() } : conDireccion ? { noticeVia: viaAviso.trim() } : {}),
      }),
    onSuccess: (r) => hecho(`${r.previsto ? 'Fecha de fin guardada' : 'Contrato terminado'}${r.avisado ? ' y cliente avisado por correo' : '. No se ha enviado ningún aviso nuevo.'}`),
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const anular = useMutation({
    mutationFn: (confirm: string) => api.post<{ cuotas: number; avisado: boolean }>(`/workspaces/${workspaceId}/fin-contrato/deshacer`, { confirm }),
    onSuccess: (r) => hecho(r.avisado ? 'Fin del contrato anulado y cliente avisado por correo' : 'Fin del contrato anulado'),
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const cambiarRecepcion = useMutation({
    mutationFn: (confirm: string) => api.post(`/workspaces/${workspaceId}/fin-contrato/recepcion`, { confirm, closed: abierta === 'cerrar', request: peticion.trim() }),
    onSuccess: () => hecho(abierta === 'cerrar' ? 'Los buzones dejarán de recibir correo en unos minutos' : 'Los buzones volverán a recibir correo en unos minutos'),
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const recepcion = accionRecepcion(estado);
  const deRecepcion = abierta === 'cerrar' || abierta === 'abrir';
  const conDireccion = pideDireccion(estado) || !!estado.aviso?.elegida;
  const terminado = estado.finContrato !== null;
  const conFecha = estado.finPrevisto !== null;
  /** Con fecha posterior a hoy; sin ella, termina en el momento. */
  const conFechaElegida = abierta === 'terminar' && dia !== '' && dia !== diaMadrid();
  const acciones: AccionFin[] = [
    ...(terminado || conFecha ? (['anular'] as const) : []),
    ...(recepcion ? [recepcion] : []),
    ...(terminado && estado.retirados && !estado.avisado ? (['avisar'] as const) : []),
    ...(!terminado ? (['terminar'] as const) : !estado.retirados && hayServicios(estado) ? (['retirar'] as const) : []),
  ];
  return (
    <Section title="Fin del contrato">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <p className="min-w-0 text-sm text-sub">{textoFin(estado)}</p>
        <div className="flex flex-wrap gap-2">
          {acciones.map((a) => (
            <Button key={a} size="sm" variant={ACCION_FIN[a].peligro && !(a === 'terminar' && conFecha) ? 'danger' : 'secondary'} onClick={() => abrir(a)}>
              {a === 'terminar' && conFecha ? 'Cambiar la fecha' : ACCION_FIN[a].boton}
            </Button>
          ))}
        </div>
      </div>
      {abierta && (
        <Confirmar
          open
          onClose={cerrar}
          title={abierta === 'terminar' && conFecha ? 'Cambiar la fecha de fin' : ACCION_FIN[abierta].boton}
          nombre={nombre}
          boton={abierta !== 'terminar' ? ACCION_FIN[abierta].boton : conFechaElegida ? 'Guardar la fecha' : 'Terminar ahora'}
          // Una fecha se puede cambiar o quitar: en rojo, solo lo que retira los servicios en el momento.
          peligro={ACCION_FIN[abierta].peligro && !conFechaElegida}
          loading={terminar.isPending || anular.isPending || cambiarRecepcion.isPending}
          onConfirm={(confirm) => (deRecepcion ? cambiarRecepcion : abierta === 'anular' ? anular : terminar).mutate(confirm)}
        >
          {abierta === 'terminar' && (
            <Field label="Último día con servicio" hint={ayudaDeLaFecha(estado)}>
              <input type="date" className="input" value={dia} min={diaMadrid()} max={estado.finMaximo} onChange={(ev) => setDia(ev.target.value)} />
            </Field>
          )}
          {deRecepcion && (
            <Field label="Petición del cliente" hint="Fecha y vía, por ejemplo: correo del 5 de enero. Sin datos personales.">
              <input className="input" value={peticion} onChange={(ev) => setPeticion(ev.target.value)} maxLength={200} required minLength={5} />
            </Field>
          )}
          {!deRecepcion && abierta !== 'anular' && conDireccion && (
            <>
              <Field
                label="Correo para avisar al cliente"
                hint={estado.aviso?.buzonPropio ? 'El de la cuenta es uno de los buzones que se cierran. Desde el fin, también recibirá aquí sus facturas.' : 'La cuenta no tiene ningún correo.'}
              >
                <input type="email" className="input" value={correo} onChange={(ev) => setCorreo(ev.target.value)} maxLength={200} required={viaAviso.trim().length < 5} />
              </Field>
              {correo.trim() === '' && (
                <Field label="Otro medio de aviso" hint="Vía y fecha, por ejemplo: teléfono, 5 de enero.">
                  <input className="input" value={viaAviso} onChange={(ev) => setViaAviso(ev.target.value)} minLength={5} maxLength={200} required />
                </Field>
              )}
            </>
          )}
          {abierta === 'avisar' ? (
            <p>El correo solo se envía si el cliente aún no lo ha recibido.</p>
          ) : (
            <ul className="list-disc space-y-1 pl-5">
              {(deRecepcion ? efectosDeLaRecepcion(abierta, estado) : abierta === 'anular' ? efectosDeAnular(estado) : efectosDelFin(estado, conFechaElegida ? dia : null)).map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          )}
        </Confirmar>
      )}
    </Section>
  );
}

function SupresionDatos({ workspaceId, nombre, estado, onChanged }: { workspaceId: string; nombre: string; estado: EstadoDatos; onChanged: () => void }) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [abierto, setAbierto] = useState(false);
  const vias = viasPosibles(estado);
  const [elegida, setElegida] = useState<Via | null>(null);
  const via = elegida ?? vias[0].key;
  const [renuncia, setRenuncia] = useState('');
  const conRenuncia = pideRenuncia(estado);
  const archivados = avisoArchivados(estado.archivadosQueSeBorran);

  const suprimir = useMutation({
    mutationFn: (confirm: string) =>
      api.post<{ supresion: Supresion }>(`/workspaces/${workspaceId}/supresion`, { confirm, via, ...(conRenuncia && renuncia.trim() ? { renuncia: renuncia.trim() } : {}) }),
    onSuccess: ({ supresion }) => {
      setAbierto(false);
      queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      if (supresion.estado === 'hecha' && !supresion.anonimizada) {
        // Sin facturas la cuenta ya no existe: no queda página que enseñar.
        toast('Datos suprimidos. La cuenta se ha eliminado.', 'ok');
        navigate('/workspaces');
        return;
      }
      toast(supresion.estado === 'hecha' ? 'Datos suprimidos' : 'Supresión en marcha. Consulta el motivo en esta página.', supresion.estado === 'hecha' ? 'ok' : 'info');
      queryClient.invalidateQueries({ queryKey: ['supresion', workspaceId] });
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const s = estado.supresion;
  if (s) {
    return (
      <Section title="Supresión de los datos">
        <div className="flex flex-col gap-3 px-4 py-3 text-sm text-sub">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <StatusBadge tone={s.estado === 'hecha' ? 'ok' : 'warn'} label={s.estado === 'hecha' ? 'Terminada' : 'Pendiente'} />
            <span>{s.hechaEn ? `Suprimidos el ${fmtDate(s.hechaEn)}` : `Solicitada el ${fmtDate(s.pedidaEn)}`}</span>
            {s.certificadoEn && <span>Certificado enviado el {fmtDate(s.certificadoEn)}</span>}
            {s.certificadoEnEspera && (
              <Link to="/client-area#certificados" className="font-medium text-acc-soft hover:underline">
                Certificado en espera
              </Link>
            )}
          </div>
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {pasosDe(s).map((p) => (
              <li key={p.label} className="inline-flex items-center gap-1.5">
                {p.hecho ? <Check size={14} className="text-ok" aria-hidden /> : <Circle size={12} className="text-subtle" aria-hidden />}
                {p.label}
                <span className="sr-only">{p.hecho ? ': hecho' : ': pendiente'}</span>
              </li>
            ))}
          </ul>
          {s.estado === 'pendiente' ? (
            <p>{s.motivo ?? 'En marcha.'} Skyway lo vuelve a intentar cada 15 minutos.</p>
          ) : (
            <p>{queQueda(s)}</p>
          )}
          {textoStripe(s) && <p>{textoStripe(s)}</p>}
          {textoBorradoReal(s) && <p>{textoBorradoReal(s)}</p>}
        </div>
      </Section>
    );
  }

  const terminado = estado.finContrato !== null;
  return (
    <Section title="Suprimir los datos" description="Elimina el correo, los proyectos y los datos personales de la cuenta. No se puede deshacer.">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <p className="min-w-0 text-sm text-sub">
          {!terminado
            ? 'Primero hay que terminar el contrato.'
            : estado.deuda
              ? 'La cuenta tiene un importe pendiente: se conservan los datos necesarios para el cobro.'
              : 'Las facturas se conservan durante el plazo legal.'}
        </p>
        <Button size="sm" variant="danger" onClick={() => setAbierto(true)} disabled={!terminado}>
          Suprimir los datos
        </Button>
      </div>
      <Confirmar
        open={abierto}
        onClose={() => setAbierto(false)}
        title="Suprimir los datos"
        nombre={nombre}
        boton="Suprimir definitivamente"
        loading={suprimir.isPending}
        onConfirm={(confirm) => suprimir.mutate(confirm)}
      >
        <p>Se eliminan los buzones con su correo, los proyectos con sus bases de datos y los datos personales. No se puede deshacer. Las copias externas caducan en 7 meses como máximo.</p>
        {archivados && <p>{archivados}</p>}
        <Field label="Solicitante">
          <select className="input" value={via} onChange={(ev) => setElegida(ev.target.value as Via)}>
            {vias.map((v) => (
              <option key={v.key} value={v.key}>
                {v.label}
              </option>
            ))}
          </select>
        </Field>
        {conRenuncia && (
          <Field label="Renuncia del cliente a la copia" hint="Solo si no la ha descargado. Indica la fecha y el medio, por ejemplo: «Correo del 3 de enero: no necesita copia».">
            <textarea className="input min-h-20" maxLength={500} value={renuncia} onChange={(ev) => setRenuncia(ev.target.value)} />
          </Field>
        )}
      </Confirmar>
    </Section>
  );
}

/** Diálogo que no se puede aceptar sin escribir el nombre exacto de la cuenta. */
function Confirmar({
  open,
  onClose,
  title,
  nombre,
  boton,
  peligro = true,
  loading,
  onConfirm,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  nombre: string;
  boton: string;
  peligro?: boolean;
  loading: boolean;
  onConfirm: (confirm: string) => void;
  children: React.ReactNode;
}) {
  const [escrito, setEscrito] = useState('');
  const cerrar = () => {
    setEscrito('');
    onClose();
  };
  return (
    <Modal open={open} onClose={cerrar} title={title}>
      <form
        className="flex flex-col gap-4 text-sm text-sub"
        onSubmit={(ev) => {
          ev.preventDefault();
          if (escrito.trim() === nombre) onConfirm(escrito.trim());
        }}
      >
        {children}
        <Field label={`Escribe «${nombre}» para confirmar`}>
          <input className="input" value={escrito} onChange={(ev) => setEscrito(ev.target.value)} autoComplete="off" spellCheck={false} />
        </Field>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={cerrar}>
            Cancelar
          </Button>
          <Button type="submit" variant={peligro ? 'danger' : 'primary'} loading={loading} disabled={escrito.trim() !== nombre}>
            {boton}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
