import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowUpRight, CreditCard, Download, MoreHorizontal, Send } from 'lucide-react';
import { cx, fmtDate, fmtMoney } from '../../utils';
import { Button, Chip, Menu, MenuItem, StatusBadge } from '../ui';
import { AccionesFactura } from './AccionesFactura';
import { ESTADO_LABEL, ESTADO_TONE, FacturaContable, METODO_LABEL, clienteDe, estadoFactura, textoVencimiento } from './contabilidad';

/** Columnas de la lista en escritorio; la cabecera y cada fila usan la misma rejilla. */
export const REJILLA_FACTURAS = 'lg:grid-cols-[140px_minmax(0,1fr)_176px_112px_150px_68px] lg:gap-x-4';

/** Cabecera de columnas: solo en escritorio, donde la fila es una rejilla. */
export function CabeceraFacturas() {
  return (
    <div className={cx('hidden border-b border-line px-4 py-2 eyebrow text-subtle lg:grid', REJILLA_FACTURAS)} aria-hidden>
      <span>Factura</span>
      <span>Cliente</span>
      <span>Estado</span>
      <span className="text-right">Importe</span>
      <span />
      <span />
    </div>
  );
}

/** Segunda línea del estado: cuándo vence, cuándo se cobró o qué falta. */
function detalleEstado(inv: FacturaContable): string {
  if (inv.status === 'issued') return textoVencimiento(inv);
  if (inv.status === 'paid') {
    // La etiqueta ya dice «Pagada»: aquí va solo cuándo y cómo.
    const metodo = inv.payment_method ? METODO_LABEL[inv.payment_method] : null;
    return [inv.paid_at ? fmtDate(inv.paid_at) : null, metodo].filter(Boolean).join(' · ');
  }
  if (inv.status === 'draft') return 'Pendiente de emitir';
  return 'No cuenta en los totales';
}

const BOTON_ICONO = 'press inline-flex rounded-md p-1.5 text-subtle transition-colors duration-[--dur-1] hover:bg-surface2 hover:text-txt disabled:opacity-50 max-sm:p-2.5';

/**
 * Una factura en las listas de «Facturas» y «Cobros». En escritorio es una
 * fila de columnas; en el móvil se apila: cliente e importe arriba, que es lo
 * que se busca con la vista; debajo, el número, el estado con los iconos al
 * lado y, si la factura pide una acción, su botón en una línea propia.
 */
export function FilaFactura({ inv, acciones, conTarjeta }: { inv: FacturaContable; acciones: AccionesFactura; conTarjeta: boolean }) {
  const navigate = useNavigate();
  const [menu, setMenu] = useState(false);
  const estado = estadoFactura(inv);
  const cliente = clienteDe(inv);
  // Sin cuenta viva (se eliminó) no hay ficha a la que ir: queda el nombre congelado.
  const cuenta = inv.workspace_name ? `/workspaces/${inv.workspace_id}?tab=facturacion` : null;
  const fecha = inv.issued_at ?? inv.created_at ?? inv.period_start;
  const emitida = inv.status === 'issued' || inv.status === 'paid';
  const cobrable = inv.status === 'issued' && inv.total_cents > 0;
  const hayMenu = emitida || !!cuenta;

  return (
    <div className={cx('grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 px-4 py-3 lg:items-center', REJILLA_FACTURAS)}>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 max-lg:order-3 max-lg:col-span-2 lg:block">
        <p className={cx('truncate text-xs', inv.number ? 'font-mono text-sub' : 'text-subtle')}>{inv.number ?? 'Sin número'}</p>
        <p className="text-xs text-subtle">{fmtDate(fecha)}</p>
      </div>

      <div className="min-w-0 max-lg:order-1">
        {cuenta ? (
          <Link to={cuenta} className="block truncate text-sm font-medium text-txt underline-offset-2 hover:underline" title={`Abrir la cuenta de ${cliente}`}>
            {cliente}
          </Link>
        ) : (
          <p className="truncate text-sm font-medium text-txt">{cliente}</p>
        )}
        <p className="flex min-w-0 items-center gap-1.5 text-xs text-subtle">
          {inv.invoice_type === 'rectificativa' && (
            <Chip size="sm" tone="neutral">
              Rectificativa
            </Chip>
          )}
          {inv.client_tax_id && <span className="truncate max-lg:hidden">{inv.client_tax_id}</span>}
        </p>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 max-lg:order-4 max-lg:self-center lg:block">
        <StatusBadge tone={ESTADO_TONE[estado]} label={ESTADO_LABEL[estado]} />
        <p className={cx('text-xs lg:mt-0.5', estado === 'overdue' ? 'text-sub' : 'text-subtle')}>{detalleEstado(inv)}</p>
      </div>

      <p className={cx('whitespace-nowrap text-right text-sm font-semibold tnum max-lg:order-2', inv.status === 'void' ? 'text-subtle line-through' : 'text-txt')}>
        {fmtMoney(inv.total_cents, inv.currency)}
      </p>

      {/* El botón de la acción que toca: en escritorio, su columna; en el móvil, la última línea. */}
      <div className={cx('max-lg:order-6 max-lg:col-span-2 lg:text-right', inv.status !== 'draft' && inv.status !== 'issued' && 'max-lg:hidden')}>
        {inv.status === 'draft' && (
          <Button size="sm" variant="secondary" onClick={() => acciones.emitir(inv)}>
            Emitir
          </Button>
        )}
        {inv.status === 'issued' && (
          <Button size="sm" variant="secondary" onClick={() => acciones.marcarPagada(inv)}>
            Marcar como pagada
          </Button>
        )}
      </div>

      <div className="flex items-center justify-end gap-1 max-lg:order-5">
        <a
          href={`/api/invoices/${inv.id}/pdf`}
          download
          className={BOTON_ICONO}
          title={inv.status === 'draft' ? 'Descargar el borrador en PDF' : 'Descargar la factura en PDF'}
          aria-label={inv.status === 'draft' ? 'Descargar el borrador en PDF' : `Descargar la factura ${inv.number ?? ''} en PDF`}
        >
          <Download size={15} />
        </a>
        {hayMenu && (
          <div className="relative">
            <button
              type="button"
              onClick={() => setMenu((v) => !v)}
              disabled={acciones.enCurso === inv.id}
              className={BOTON_ICONO}
              aria-label={`Más acciones de la factura de ${cliente}`}
              aria-haspopup="menu"
              aria-expanded={menu}
            >
              <MoreHorizontal size={16} />
            </button>
            <Menu open={menu} onClose={() => setMenu(false)} className="w-[230px]">
              {emitida && (
                <MenuItem
                  icon={<Send size={14} />}
                  onClick={() => {
                    setMenu(false);
                    acciones.enviar(inv);
                  }}
                >
                  Enviar por correo al cliente
                </MenuItem>
              )}
              {conTarjeta && cobrable && (
                <MenuItem
                  icon={<CreditCard size={14} />}
                  onClick={() => {
                    setMenu(false);
                    acciones.crearEnlaceDePago(inv);
                  }}
                >
                  Crear enlace de pago
                </MenuItem>
              )}
              {cuenta && (
                <MenuItem
                  icon={<ArrowUpRight size={14} />}
                  onClick={() => {
                    setMenu(false);
                    navigate(cuenta);
                  }}
                >
                  {inv.status === 'draft' ? 'Revisar en la cuenta' : 'Ver en la cuenta'}
                </MenuItem>
              )}
            </Menu>
          </div>
        )}
      </div>
    </div>
  );
}
