import { Link } from 'react-router-dom';
import { AlertTriangle, FileText, Rocket, Send, Zap } from 'lucide-react';
import { Button, Skeleton } from '../ui';
import { TotalesPresupuesto } from '../negocio/TotalesPresupuesto';
import { QuotePreviewResponse, dinero, numero } from '../../negocio';
import { Activacion, LaunchMode } from '../../lanzamiento';
import { cx } from '../../utils';

/*
 * Resumen del lanzamiento: líneas, totales del servidor, lo que se activará y
 * las tres salidas. Se pinta en la columna fija (escritorio) y en la hoja que
 * abre la barra inferior (móvil).
 */

export interface LineaResumen {
  key: string;
  nombre: string;
  qty: number;
  periodo: 'once' | 'monthly' | 'yearly';
}

export function Resumen({
  lineas,
  preview,
  previewError,
  calculando,
  currency,
  depositPct,
  activaciones,
  canSendMail,
  pendiente,
  numErrores,
  onSalir,
  fijo,
}: {
  lineas: LineaResumen[];
  preview: QuotePreviewResponse | null;
  previewError: string | null;
  calculando: boolean;
  currency: string;
  depositPct: number;
  activaciones: Activacion[];
  canSendMail: boolean;
  /** Salida en curso: las tres se bloquean hasta que responda. */
  pendiente: LaunchMode | null;
  numErrores: number;
  onSalir: (m: LaunchMode) => void;
  /**
   * En la columna fija: el detalle se desplaza dentro y las salidas quedan
   * siempre a la vista, aunque el resumen sea más alto que la pantalla.
   */
  fijo?: boolean;
}) {
  const importeDe = (i: number) => preview?.lines[i]?.amountCents ?? null;
  return (
    <div className={cx('flex flex-col gap-4', fijo && 'min-h-0 flex-1')}>
      <div className={cx('flex flex-col gap-4', fijo && '-mx-1 min-h-0 overflow-y-auto px-1')}>
      {lineas.length === 0 ? (
        <p className="text-xs leading-5 text-subtle">Todavía no hay productos seleccionados. Los que añadas aparecerán aquí con su importe.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {lineas.map((l, i) => {
            const importe = importeDe(i);
            return (
              <li key={l.key} className="flex items-baseline justify-between gap-3 text-sm">
                <span className="min-w-0 break-words text-sub">
                  {l.qty !== 1 && <span className="tnum text-subtle">{numero(l.qty)} × </span>}
                  {l.nombre}
                </span>
                <span className={cx('shrink-0 tnum text-txt', calculando && 'opacity-60')}>
                  {importe != null ? dinero(importe, currency) : '—'}
                  {l.periodo !== 'once' && <span className="text-xs text-subtle">{l.periodo === 'monthly' ? '/mes' : '/año'}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {lineas.length > 0 && (
        <div className="border-t border-line pt-3">
          {previewError ? (
            <p role="alert" className="text-xs leading-5 text-err">
              No se han podido calcular los totales: {previewError}
            </p>
          ) : preview ? (
            <div className={cx('transition-opacity', calculando && 'opacity-60')}>
              <TotalesPresupuesto totals={preview.totals} currency={currency} depositPct={depositPct} />
            </div>
          ) : (
            <div className="flex flex-col gap-2" aria-busy>
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          )}
        </div>
      )}

      {activaciones.length > 0 && (
        <div className="border-t border-line pt-3">
          <p className="mb-2 eyebrow text-subtle">Al activarse</p>
          <ul className="flex flex-col gap-2">
            {activaciones.map((a) => (
              <li key={a.productId} className="flex items-start gap-2 text-xs leading-5">
                <Zap size={12} className="mt-1 shrink-0 text-acc-soft" aria-hidden />
                <span className="min-w-0">
                  <span className="text-txt">{a.texto}</span>
                  <span className="text-subtle"> · {a.nombre}</span>
                  {a.aviso && <span className="block text-warn">{a.aviso}</span>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      </div>

      <div className="flex shrink-0 flex-col gap-2 border-t border-line pt-4">
        <Button onClick={() => onSalir('send')} loading={pendiente === 'send'} disabled={!!pendiente && pendiente !== 'send'}>
          <Send size={14} /> {canSendMail ? 'Enviar al cliente' : 'Marcar como enviado'}
        </Button>
        {!canSendMail && (
          <p className="text-micro leading-4 text-subtle">
            No hay correo saliente configurado: el presupuesto se marca como enviado y tienes que copiar el enlace y enviarlo.{' '}
            <Link to="/settings#correo" className="text-acc-soft hover:underline">
              Configurarlo en Ajustes
            </Link>
          </p>
        )}
        <Button variant="secondary" onClick={() => onSalir('activate')} loading={pendiente === 'activate'} disabled={!!pendiente && pendiente !== 'activate'}>
          <Rocket size={14} /> Activar ya
        </Button>
        <Button variant="ghost" onClick={() => onSalir('draft')} loading={pendiente === 'draft'} disabled={!!pendiente && pendiente !== 'draft'}>
          <FileText size={14} /> Guardar borrador
        </Button>
        {numErrores > 0 && (
          <p role="alert" className="flex items-center gap-1.5 text-xs text-err">
            <AlertTriangle size={12} aria-hidden />
            {numErrores === 1 ? 'Hay un campo por revisar.' : `Hay ${numErrores} campos por revisar.`}
          </p>
        )}
      </div>
    </div>
  );
}
