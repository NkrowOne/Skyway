import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ExternalLink, Plus, X } from 'lucide-react';
import { api } from '../../api';
import { REQUEST_STATUS_LABEL, REQUEST_STATUS_TONE, type RequestStatus } from '../../negocio';
import { cx, fmtDate, fmtMoney, type Tone } from '../../utils';
import { Chip, CopyButton, ErrorState, Skeleton, StatusBadge, useToast } from '../ui';
import type { Fila } from './datos';

/** La ficha común de una cuenta (`fichaComun`), con lo que se enseña aquí. */
interface FichaCuenta {
  contacto: { nombre: string | null; correo: string | null; telefono: string | null };
  facturas: { id: string; numero: string; estado: 'issued' | 'paid' | 'void'; totalCents: number; pendienteCents: number; vencida: boolean; transferenciaAvisada: boolean }[];
  presupuestos: { id: string; numero: string; titulo: string; aceptable: boolean }[];
  servicios: string[];
  porFirmar: string[];
  solicitudes: { numero: string | null; asunto: string; estado: RequestStatus; fecha: number }[];
  dominios: { nombre: string; web: boolean; correo: boolean; caduca?: number }[];
  correo: { buzones: unknown[] } | null;
}

export function Ficha({ conversacion: c, etiquetasEnUso }: { conversacion: Fila; etiquetasEnUso: string[] }) {
  const ficha = useQuery({
    queryKey: ['whatsapp', 'ficha', c.id, c.cuenta?.id ?? ''],
    queryFn: () => api.get<{ telefono: string; nombrePerfil: string | null; desde: number; ficha: FichaCuenta | null }>(`/whatsapp/bandeja/${encodeURIComponent(c.id)}/ficha`),
    // Pregunta también a Mailway: no hace falta con cada mensaje.
    staleTime: 60_000,
  });
  const f = ficha.data?.ficha;
  const facturas = f ? [...f.facturas].sort((a, b) => Number(b.pendienteCents > 0) - Number(a.pendienteCents > 0)).slice(0, 4) : [];

  return (
    <div className="divide-y divide-line text-sm">
      <Bloque titulo="Contacto" accion={c.cuenta && <Enlace to={`/workspaces/${encodeURIComponent(c.cuenta.id)}`}>Ver cuenta</Enlace>}>
        {ficha.isLoading ? (
          <Skeleton className="h-10" />
        ) : ficha.isError || !ficha.data ? (
          <ErrorState compact error={ficha.error} onRetry={() => ficha.refetch()} retrying={ficha.isFetching} />
        ) : (
          <>
            {(f?.contacto.nombre ?? ficha.data.nombrePerfil) && <p className="break-words font-medium">{f?.contacto.nombre ?? ficha.data.nombrePerfil}</p>}
            <Dato valor={ficha.data.telefono} />
            {f?.contacto.correo && <Dato valor={f.contacto.correo} />}
            <p className="text-xs text-subtle">
              {c.avisosWhatsapp ? 'Acepta los avisos por WhatsApp' : 'Sin permiso para recibir avisos'} · Primer mensaje: {fmtDate(ficha.data.desde)}
            </p>
          </>
        )}
      </Bloque>

      <Etiquetas key={c.etiquetas.join('\n')} conversacion={c} enUso={etiquetasEnUso} />

      {f && (
        <>
          {f.porFirmar.length > 0 && (
            <Bloque titulo="Pendiente de firma">
              {f.porFirmar.map((t) => (
                <Linea key={t} texto={t} estado={{ tone: 'warn', label: 'Sin firmar' }} />
              ))}
            </Bloque>
          )}
          {facturas.length > 0 && (
            <Bloque titulo="Facturas">
              {facturas.map((i) => (
                <Linea
                  key={i.id}
                  texto={i.numero}
                  detalle={`${fmtMoney(i.pendienteCents || i.totalCents)}${i.transferenciaAvisada && i.pendienteCents ? ' · transferencia avisada' : ''}`}
                  estado={i.estado === 'void' ? { tone: 'neutral', label: 'Anulada' } : i.vencida ? { tone: 'err', label: 'Vencida' } : i.pendienteCents > 0 ? { tone: 'warn', label: 'Pendiente' } : { tone: 'ok', label: 'Pagada' }}
                />
              ))}
            </Bloque>
          )}
          {f.presupuestos.some((p) => p.aceptable) && (
            <Bloque titulo="Presupuestos">
              {f.presupuestos
                .filter((p) => p.aceptable)
                .map((p) => (
                  <Linea key={p.id} texto={p.numero} detalle={p.titulo} estado={{ tone: 'info', label: 'Enviado' }} />
                ))}
            </Bloque>
          )}
          {(f.dominios.length > 0 || f.servicios.length > 0) && (
            <Bloque titulo="Servicios">
              {f.dominios.map((d) => (
                <Linea key={d.nombre} texto={d.nombre} detalle={[d.web && 'Web', d.correo && 'Correo', d.caduca && `Dominio hasta el ${fmtDate(d.caduca)}`].filter(Boolean).join(' · ')} />
              ))}
              {f.correo && <p className="text-xs text-sub">{f.correo.buzones.length === 1 ? '1 buzón' : `${f.correo.buzones.length} buzones`}</p>}
              {f.servicios.length > 0 && <p className="break-words text-xs text-sub">{f.servicios.join(', ')}</p>}
            </Bloque>
          )}
          {f.solicitudes.length > 0 && (
            <Bloque titulo="Solicitudes">
              {f.solicitudes.slice(0, 4).map((s, i) => (
                <Linea key={s.numero ?? i} texto={s.numero ?? fmtDate(s.fecha)} detalle={s.asunto} estado={{ tone: REQUEST_STATUS_TONE[s.estado], label: REQUEST_STATUS_LABEL[s.estado] }} />
              ))}
            </Bloque>
          )}
        </>
      )}
    </div>
  );
}

function Bloque({ titulo, accion, children }: { titulo: string; accion?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2 px-5 py-4">
      <div className="flex min-h-6 items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{titulo}</h3>
        {accion}
      </div>
      {children}
    </section>
  );
}

const Enlace = ({ to, children }: { to: string; children: React.ReactNode }) => (
  <Link to={to} className="press inline-flex min-h-6 items-center gap-1 text-xs font-medium text-sub underline decoration-line2 underline-offset-4 hover:text-txt max-sm:min-h-11">
    {children} <ExternalLink size={11} aria-hidden />
  </Link>
);

const Dato = ({ valor }: { valor: string }) => (
  <p className="flex min-w-0 items-center gap-1 text-sub">
    <span className="min-w-0 break-all">{valor}</span>
    <CopyButton value={valor} />
  </p>
);

function Linea({ texto, detalle, estado }: { texto: string; detalle?: string; estado?: { tone: Tone; label: string } }) {
  return (
    <div className="flex items-start justify-between gap-2">
      <span className="min-w-0">
        <span className="block break-words">{texto}</span>
        {detalle && <span className="line-clamp-2 break-words text-xs text-sub">{detalle}</span>}
      </span>
      {estado && <StatusBadge tone={estado.tone} label={estado.label} />}
    </div>
  );
}

const MAX_ETIQUETAS = 8;

function Etiquetas({ conversacion: c, enUso }: { conversacion: Fila; enUso: string[] }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [abierto, setAbierto] = useState(false);
  const [texto, setTexto] = useState('');
  const guardar = useMutation({
    mutationFn: (etiquetas: string[]) => api.put(`/whatsapp/bandeja/${encodeURIComponent(c.id)}/etiquetas`, { etiquetas }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['whatsapp'] }),
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const lista = `etiquetas-${c.id}`;
  const nueva = texto.trim();
  return (
    <Bloque
      titulo="Etiquetas"
      accion={
        !abierto &&
        c.etiquetas.length < MAX_ETIQUETAS && (
          <button type="button" onClick={() => setAbierto(true)} className="press inline-flex min-h-6 items-center gap-1 text-xs font-medium text-sub hover:text-txt max-sm:min-h-11">
            <Plus size={12} aria-hidden /> Añadir
          </button>
        )
      }
    >
      {c.etiquetas.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {c.etiquetas.map((e) => (
            <li key={e} className="max-w-full">
              <Chip className={cx('max-w-full !shrink pr-0.5 max-sm:h-9', guardar.isPending && 'opacity-60')}>
                <span className="min-w-0 truncate">{e}</span>
                <button type="button" onClick={() => guardar.mutate(c.etiquetas.filter((x) => x !== e))} disabled={guardar.isPending} className="press inline-flex size-[1.125rem] shrink-0 items-center justify-center rounded-[4px] hover:bg-surface2 hover:text-txt max-sm:size-8" aria-label={`Retirar la etiqueta ${e}`}>
                  <X size={11} />
                </button>
              </Chip>
            </li>
          ))}
        </ul>
      )}
      {abierto && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (nueva) guardar.mutate([...c.etiquetas, nueva]);
          }}
        >
          <input
            className="input"
            autoFocus
            list={lista}
            maxLength={30}
            value={texto}
            aria-label="Etiqueta nueva"
            placeholder="Escribe y pulsa Intro"
            enterKeyHint="done"
            onChange={(e) => setTexto(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              // Cierra el campo, no la ficha.
              e.stopPropagation();
              e.nativeEvent.stopImmediatePropagation();
              setAbierto(false);
            }}
            onBlur={() => !nueva && setAbierto(false)}
          />
          <datalist id={lista}>
            {enUso.filter((e) => !c.etiquetas.includes(e)).map((e) => (
              <option key={e} value={e} />
            ))}
          </datalist>
        </form>
      )}
    </Bloque>
  );
}
