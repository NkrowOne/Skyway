import { Fragment, type ReactNode } from 'react';
import { ChevronDown, ExternalLink, Image as Imagen, List, Reply } from 'lucide-react';
import { cx } from '../../utils';
import { bloquesDe, formaDe, type Forma, type Tarjeta, type Trozo } from './formato';

/*
 * Un mensaje con el aspecto que tiene en el teléfono del cliente: su formato, su imagen, sus
 * botones, su lista y sus tarjetas. Los botones se enseñan, no se pulsan.
 */

// Copias reducidas de las que envía el asistente (`whatsapp/imagenes` de Nubimio), con su mismo nombre.
const IMAGENES = import.meta.glob<string>('./imagenes/*.webp', { eager: true, query: '?url', import: 'default' });

// `anywhere` y no `break-words`: una dirección larga no ensancha la burbuja.
export const TEXTO = 'min-w-0 [overflow-wrap:anywhere] text-base';

const ETIQUETA = { negrita: 'strong', cursiva: 'em', tachado: 's', codigo: 'code' } as const;

function Trozos({ trozos }: { trozos: Trozo[] }): ReactNode {
  return trozos.map((t, i) => {
    if (typeof t === 'string') return <Fragment key={i}>{t}</Fragment>;
    const E = ETIQUETA[t.estilo];
    return (
      <E key={i} className={t.estilo === 'negrita' ? 'font-semibold' : t.estilo === 'codigo' ? 'font-mono text-[.92em]' : undefined}>
        <Trozos trozos={t.dentro} />
      </E>
    );
  });
}

/** El texto de un mensaje con su formato. */
export function TextoWhatsapp({ texto }: { texto: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      {bloquesDe(texto).map((b, i) => {
        switch (b.clase) {
          case 'texto':
            return (
              <p key={i} className="whitespace-pre-wrap">
                <Trozos trozos={b.trozos} />
              </p>
            );
          case 'cita':
            return (
              <blockquote key={i} className="border-l-2 border-current pl-2.5">
                <Trozos trozos={b.trozos} />
              </blockquote>
            );
          case 'codigo':
            return (
              <pre key={i} className="whitespace-pre-wrap font-mono text-[.92em]">
                {b.texto}
              </pre>
            );
          case 'lista':
            return (
              <ul key={i} className="flex flex-col gap-0.5">
                {b.puntos.map((p, j) => (
                  <li key={j} className="flex gap-2">
                    <span className="shrink-0 tabular-nums" aria-hidden={p.marca === '•'}>
                      {p.marca}
                    </span>
                    <span className="min-w-0">
                      <Trozos trozos={p.trozos} />
                    </span>
                  </li>
                ))}
              </ul>
            );
        }
      })}
    </div>
  );
}

function Cabecera({ nombre }: { nombre: string }) {
  const url = IMAGENES[`./imagenes/${nombre}.webp`];
  if (url) return <img src={url} alt="" width={600} height={314} loading="lazy" className="block h-auto w-full" />;
  // Una que se prepara para ese cliente, como el gráfico de sus visitas, no se guarda.
  return (
    <span className="flex items-center gap-1.5 border-b border-line2 px-3.5 py-2 text-xs font-medium text-sub">
      <Imagen size={13} aria-hidden /> Imagen
    </span>
  );
}

const PIEZA = 'flex min-h-10 items-center justify-center gap-1.5 border-t border-line2 px-3 py-2 text-center text-sm font-medium [overflow-wrap:anywhere]';

function Botones({ rotulos }: { rotulos: string[] }) {
  return (
    <ul aria-label="Botones del mensaje">
      {rotulos.map((r, i) => (
        <li key={i} className={PIEZA}>
          <Reply size={14} className="shrink-0 text-sub" aria-hidden /> {r}
        </li>
      ))}
    </ul>
  );
}

function Lista({ lista }: { lista: NonNullable<Forma['lista']> }) {
  return (
    <details className="group">
      {/* El anillo del foco va hacia dentro: la burbuja recorta lo que sale de ella. */}
      <summary className={cx(PIEZA, 'cursor-pointer list-none hover:bg-line2/40 focus-visible:-outline-offset-2 max-sm:min-h-11 [&::-webkit-details-marker]:hidden')}>
        <List size={14} className="shrink-0 text-sub" aria-hidden /> {lista.boton}
        <ChevronDown size={14} className="shrink-0 text-sub transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden />
      </summary>
      <div className="flex flex-col gap-3 border-t border-line2 px-3.5 py-3">
        {lista.secciones.map((s, i) => (
          <div key={i} className="flex flex-col gap-1.5">
            {s.titulo && <p className="text-xs font-medium text-sub">{s.titulo}</p>}
            <ul className="flex flex-col gap-1.5">
              {s.filas.map((f, j) => (
                <li key={j}>
                  <span className="block text-sm font-medium">{f.titulo}</span>
                  {f.descripcion && <span className="block text-xs text-sub">{f.descripcion}</span>}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </details>
  );
}

function Tarjetas({ tarjetas }: { tarjetas: Tarjeta[] }) {
  return (
    // Se desplaza de lado, como en WhatsApp: con el foco, también con las flechas.
    // Cada una, al 85 % como mucho: en el móvil más estrecho también asoma la siguiente.
    <ul tabIndex={0} aria-label="Tarjetas del mensaje" className="flex w-full snap-x gap-2 overflow-x-auto overscroll-x-contain rounded-xl pb-1.5">
      {tarjetas.map((t, i) => (
        <li key={i} className="flex w-60 max-w-[85%] shrink-0 snap-start flex-col overflow-hidden rounded-xl bg-surface3">
          {t.imagen && <Cabecera nombre={t.imagen} />}
          <div className={cx(TEXTO, 'flex-1 px-3.5 py-2.5')}>
            <TextoWhatsapp texto={t.texto} />
          </div>
          {t.botones && <Botones rotulos={t.botones} />}
        </li>
      ))}
    </ul>
  );
}

/** Todo lo que lleva un mensaje. `caja` son los colores y la forma de su burbuja. */
export function CuerpoDeMensaje({ m, caja }: { m: Parameters<typeof formaDe>[0]; caja: string }) {
  const f = formaDe(m);
  const piezas = f.imagen || f.botones || f.enlace || f.lista;
  return (
    <>
      {(f.titulo || f.cuerpo || piezas) && (
        <div className={cx('min-w-0 max-w-full overflow-hidden rounded-xl border', piezas && 'w-80', caja)}>
          {f.imagen && <Cabecera nombre={f.imagen} />}
          <div className={cx(TEXTO, 'flex flex-col gap-1.5 px-3.5 py-2')}>
            {f.titulo && <p className="font-semibold">{f.titulo}</p>}
            {f.cuerpo && <TextoWhatsapp texto={f.cuerpo} />}
            {f.pie && <p className="text-xs text-sub">{f.pie}</p>}
          </div>
          {f.botones && <Botones rotulos={f.botones} />}
          {f.enlace && (
            <p className={PIEZA}>
              <ExternalLink size={14} className="shrink-0 text-sub" aria-hidden /> {f.enlace}
            </p>
          )}
          {f.lista && <Lista lista={f.lista} />}
        </div>
      )}
      {f.tarjetas && <Tarjetas tarjetas={f.tarjetas} />}
    </>
  );
}
