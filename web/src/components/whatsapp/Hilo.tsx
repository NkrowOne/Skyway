import { useRef, useState } from 'react';
import { AlertTriangle, Bot, FileText, Image as Imagen, Lock, Mic, Sticker, Trash2, UserRound, Video } from 'lucide-react';
import { cx } from '../../utils';
import { ConfirmModal, IconoEstado } from '../ui';
import { VisorImagenes } from '../VisorImagenes';
import { cuando, explicacionDeArchivo, hiloDe, hora, nombreDeClase, nombreDelDia, sinFirma, type Archivo, type Detalle, type Envio, type Mensaje, type Nota } from './datos';

const ICONO: Record<Archivo['clase'], typeof Imagen> = { imagen: Imagen, sticker: Sticker, audio: Mic, video: Video, documento: FileText };

/** La conversación entera: lo que se han dicho, las notas del equipo y lo que está por salir. */
export function Hilo({
  detalle,
  ahora,
  onEliminarNota,
  onEliminarArchivo,
}: {
  detalle: Detalle;
  ahora: number;
  onEliminarNota: (id: string) => void;
  onEliminarArchivo: (id: string) => Promise<unknown>;
}) {
  const entradas = hiloDe(detalle);
  if (entradas.length === 0) return <p className="m-auto text-sm text-sub">Sin mensajes.</p>;
  return (
    <ol className="mt-auto flex flex-col gap-2.5" aria-label="Mensajes">
      {entradas.map((e) => {
        switch (e.clase) {
          case 'dia':
            return (
              <li key={e.id} className="py-1 text-center text-xs font-medium text-subtle">
                {nombreDelDia(e.fecha, ahora)}
              </li>
            );
          case 'nota':
            return <NotaInterna key={e.id} nota={e.nota} onEliminar={() => onEliminarNota(e.nota.id)} />;
          case 'envio':
            return <EnvioPendiente key={e.id} envio={e.envio} ahora={ahora} />;
          case 'mensaje':
            return <Burbuja key={e.id} m={e.mensaje} conversacionId={detalle.conversacion.id} onEliminarArchivo={onEliminarArchivo} />;
        }
      })}
    </ol>
  );
}

// `anywhere` y no `break-words`: una dirección larga no ensancha la burbuja.
const CAJA = 'min-w-0 max-w-full whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl border px-3.5 py-2 text-base';

function Burbuja({ m, conversacionId, onEliminarArchivo }: { m: Mensaje; conversacionId: string; onEliminarArchivo: (id: string) => Promise<unknown> }) {
  // La derivación consta en la conversación, pero nunca se envía al cliente.
  if (m.tipo === 'derivacion')
    return (
      <li className="mx-auto flex max-w-[85%] items-center gap-1.5 py-1 text-center text-xs text-subtle">
        <UserRound size={12} className="shrink-0" aria-hidden /> {m.texto} · {hora(m.fecha)}
      </li>
    );
  const suyo = m.direccion === 'in';
  // Lo que escribe primero el equipo sale con un texto aprobado, y el servidor lo guarda como del sistema.
  const persona = m.autor === 'persona' || m.tipo === 'aviso_cliente';
  const firma = persona ? 'Equipo' : m.autor === 'bot' ? 'Asistente' : 'Automático';
  return (
    <li className={cx('flex max-w-[min(85%,36rem)] flex-col gap-1', suyo ? 'items-start self-start' : 'items-end self-end')}>
      {m.archivo && <ArchivoRecibido a={m.archivo} conversacionId={conversacionId} onEliminar={onEliminarArchivo} />}
      {(m.texto || !m.archivo) && (
        <p className={cx(CAJA, suyo ? 'rounded-bl-sm border-line bg-surface' : persona ? 'rounded-br-sm border-transparent bg-acc text-bg' : 'rounded-br-sm border-transparent bg-surface3')}>
          {(persona ? sinFirma(m.texto) : m.texto) || <span className="text-sub">Archivo recibido</span>}
        </p>
      )}
      <span className="flex items-center gap-1 px-1 text-xs text-subtle">
        {!suyo && m.autor === 'bot' && <Bot size={12} aria-hidden />}
        {suyo ? '' : `${firma} · `}
        {hora(m.fecha)}
      </span>
    </li>
  );
}

function ArchivoRecibido({ a, conversacionId, onEliminar }: { a: Archivo; conversacionId: string; onEliminar: (id: string) => Promise<unknown> }) {
  const [grande, setGrande] = useState(false);
  const [eliminar, setEliminar] = useState(false);
  const [borrando, setBorrando] = useState(false);
  const [falla, setFalla] = useState(false);
  const mini = useRef<HTMLButtonElement>(null);
  const Icono = ICONO[a.clase];
  const url = `/api/whatsapp/bandeja/${encodeURIComponent(conversacionId)}/archivos/${encodeURIComponent(a.id)}`;
  const nombre = nombreDeClase(a);

  const confirmar = (
    <ConfirmModal
      open={eliminar}
      title="Eliminar el archivo"
      message="Se elimina de Skyway y no es posible recuperarlo. El cliente lo conserva en su teléfono."
      confirmLabel="Eliminar"
      loading={borrando}
      onClose={() => {
        setEliminar(false);
        // Al cancelar, se vuelve a la imagen que se estaba viendo (el audio no tiene visor).
        if (a.clase !== 'audio') setGrande(true);
      }}
      onConfirm={() => {
        setBorrando(true);
        onEliminar(a.id)
          .then(() => setEliminar(false))
          // El aviso ya lo da quien elimina.
          .catch(() => undefined)
          .finally(() => setBorrando(false));
      }}
    />
  );
  const boton = (
    <button type="button" onClick={() => setEliminar(true)} className="press inline-flex size-8 shrink-0 items-center justify-center rounded-md text-subtle hover:bg-surface2 hover:text-err max-sm:size-11" title="Eliminar el archivo" aria-label={`Eliminar: ${nombre}`}>
      <Trash2 size={14} />
    </button>
  );

  if (a.estado !== 'guardado' || falla)
    return (
      <div className="flex max-w-full items-start gap-2.5 rounded-xl border border-line bg-surface px-3.5 py-2.5">
        <Icono size={16} className="mt-0.5 shrink-0 text-sub" aria-hidden />
        <span className="min-w-0">
          <span className="block break-words text-sm font-medium">{a.nombre ? `${nombre}: ${a.nombre}` : nombre}</span>
          <span className="block text-xs text-sub">{falla ? 'No se ha podido abrir el archivo.' : explicacionDeArchivo(a)}</span>
        </span>
      </div>
    );

  if (a.clase === 'audio')
    return (
      <div className="flex w-[min(20rem,78vw)] flex-col gap-1.5 rounded-xl border border-line bg-surface py-2 pl-3.5 pr-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-sub">
          <Mic size={13} aria-hidden /> <span className="flex-1">Audio</span> {boton}
        </span>
        <audio controls preload="metadata" src={url} onError={() => setFalla(true)} className="h-10 w-full" />
        {confirmar}
      </div>
    );

  return (
    <div>
      <span className="mb-1 flex items-center gap-1.5 px-1 text-xs font-medium text-sub">
        <Icono size={13} aria-hidden /> {nombre}
      </span>
      <button ref={mini} type="button" onClick={() => setGrande(true)} className="press block overflow-hidden rounded-xl" aria-label={`Ampliar: ${nombre}`}>
        <img
          src={url}
          alt={`${nombre} del cliente`}
          loading="lazy"
          onError={() => setFalla(true)}
          className={a.clase === 'sticker' ? 'size-32 object-contain' : 'max-h-72 min-h-16 w-auto max-w-[min(20rem,70vw)] border border-line bg-surface2 object-cover'}
        />
      </button>
      {grande && (
        <VisorImagenes
          imagenes={[{ nombre, url, bytes: a.bytes }]}
          indice={0}
          onIndice={() => undefined}
          // Tras cancelar el borrado, el visor no sabe desde dónde se abrió: el foco vuelve a la miniatura.
          onClose={() => {
            setGrande(false);
            mini.current?.focus();
          }}
          sinDescarga
          // El visor ocupa la capa superior: se cierra antes de pedir la confirmación.
          onEliminar={() => {
            setGrande(false);
            setEliminar(true);
          }}
        />
      )}
      {confirmar}
    </div>
  );
}

function NotaInterna({ nota, onEliminar }: { nota: Nota; onEliminar: () => void }) {
  return (
    <li className="flex items-start gap-2.5 rounded-xl bg-warn-fondo px-3.5 py-2.5">
      <Lock size={14} className="mt-1 shrink-0 text-warn-vivo" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="whitespace-pre-wrap break-words text-base">{nota.texto}</p>
        <p className="mt-0.5 break-words text-xs text-warn">
          Nota interna · {nota.autor} · {hora(nota.fecha)}
        </p>
      </div>
      <button type="button" onClick={onEliminar} className="press -my-1 inline-flex size-8 shrink-0 items-center justify-center rounded-md text-warn hover:bg-surface/60 max-sm:size-11" title="Eliminar la nota" aria-label="Eliminar la nota">
        <Trash2 size={14} />
      </button>
    </li>
  );
}

function EnvioPendiente({ envio, ahora }: { envio: Envio; ahora: number }) {
  const falla = envio.estado === 'no_enviado';
  const duda = envio.estado === 'sin_confirmar';
  return (
    <li className="flex max-w-[min(85%,36rem)] flex-col items-end gap-1 self-end">
      <p className={cx(CAJA, 'rounded-br-sm border-dashed bg-surface', falla ? 'border-err' : duda ? 'border-warn' : 'border-line2 text-sub')}>{sinFirma(envio.texto)}</p>
      <span className={cx('flex items-center gap-1 px-1 text-xs', falla ? 'text-err' : duda ? 'text-warn' : 'text-subtle')} role={falla || duda ? 'status' : undefined}>
        {falla ? <IconoEstado tone="err" size={12} /> : duda && <AlertTriangle size={12} aria-hidden />}
        {falla
          ? 'No enviado: WhatsApp lo ha rechazado'
          : duda
            ? 'Sin confirmar: no consta si ha llegado. No se repite automáticamente'
            : envio.sale && envio.sale > ahora + 60_000
              ? `Envío previsto: ${cuando(envio.sale, ahora)}`
              : 'Enviando…'}
      </span>
    </li>
  );
}
