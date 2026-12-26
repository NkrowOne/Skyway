import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowUpRight, Check, CreditCard, Download, FileCheck, Landmark, MoreHorizontal, Send } from 'lucide-react';
import { Orden } from '../../orden';
import { cx, fmtDate, fmtMoney } from '../../utils';
import { CabeceraLista, ColumnaOrden, descargar } from '../listas';
import { Button, Chip, Menu, MenuItem, StatusBadge } from '../ui';
import { AccionesFactura } from './AccionesFactura';
import { admiteCobroRetirado } from './CobroRetirado';
import { ESTADO_LABEL, ESTADO_TONE, FacturaContable, METODO_LABEL, clienteDe, estadoFactura, fechaDe, textoVencimiento, venceEnBreve } from './contabilidad';

/** Columnas de la lista en escritorio; la cabecera y cada fila usan la misma rejilla. */
const REJILLA_FACTURAS = 'lg:grid-cols-[minmax(0,1fr)_8.75rem_10.75rem_7.25rem_10.25rem_4.25rem] lg:gap-x-4';

/**
 * Cabecera de columnas: solo en escritorio, donde la fila es una rejilla. Con
 * `orden`, sus títulos ordenan la lista; sin él (Cobros, que va por urgencia)
 * solo la rotulan.
 */
export function CabeceraFacturas({ orden, onOrden }: { orden?: Orden<FacturaContable>; onOrden?: (valor: string) => void }) {
  const columna = (clave: string, texto: string, className?: string) =>
    orden && onOrden ? <ColumnaOrden orden={orden} clave={clave} onChange={onOrden} className={className} /> : <span className={className}>{texto}</span>;
  return (
    <CabeceraLista rejilla={REJILLA_FACTURAS}>
      {columna('cliente', 'Cliente', 'justify-self-start')}
      {columna('fecha', 'Factura', 'justify-self-start')}
      <span>Estado</span>
      {columna('importe', 'Importe', 'justify-self-end')}
    </CabeceraLista>
  );
}

/** Segunda línea del estado: cuándo vence, cuándo se cobró o qué falta. */
function detalleEstado(inv: FacturaContable): string {
  if (inv.status === 'issued') return textoVencimiento(inv);
  if (inv.status === 'paid') {
    // La etiqueta ya dice «Cobrada»: aquí va solo cuándo y cómo.
    const metodo = inv.payment_method ? METODO_LABEL[inv.payment_method] : null;
    return [inv.paid_at ? fmtDate(inv.paid_at) : null, metodo].filter(Boolean).join(' · ');
  }
  // Un borrador lleva al lado el botón de emitirlo: no hace falta decirlo también aquí.
  return inv.status === 'void' ? 'No cuenta en los totales' : '';
}

const BOTON_ICONO = 'press inline-flex rounded-md p-1.5 text-subtle transition-colors duration-[--dur-1] hover:bg-surface2 hover:text-txt disabled:opacity-50 max-sm:p-2.5';

/**
 * Una factura en las listas de «Facturas» y «Cobros». En escritorio es una
 * fila de columnas; en el móvil son dos líneas (cliente e importe; número y
 * estado) y las acciones van en el menú. Con `conBoton` (Cobros), la acción que
 * toca conserva su botón también en el móvil.
 */
export function FilaFactura({ inv, acciones, conTarjeta, conBoton }: { inv: FacturaContable; acciones: AccionesFactura; conTarjeta: boolean; conBoton?: boolean }) {
  const navigate = useNavigate();
  const [menu, setMenu] = useState(false);
  const estado = estadoFactura(inv);
  const detalle = detalleEstado(inv);
  const cliente = clienteDe(inv);
  // Sin cuenta viva (se eliminó) no hay ficha a la que ir: queda el nombre congelado.
  const cuenta = inv.workspace_name ? `/workspaces/${inv.workspace_id}?tab=facturacion` : null;
  const fecha = fechaDe(inv);
  const emitida = inv.status === 'issued' || inv.status === 'paid';
  const cobrable = inv.status === 'issued' && inv.total_cents > 0;
  const textoPdf = inv.status === 'draft' ? 'Descargar el borrador en PDF' : 'Descargar la factura en PDF';
  const pdf = `/api/invoices/${inv.id}/pdf`;
  const elegir = (accion: () => void) => () => {
    setMenu(false);
    accion();
  };

  return (
    <div className={cx('grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-x-3 gap-y-1 py-2.5 pl-4 pr-2 lg:min-h-[3.75rem] lg:items-center lg:px-4 lg:py-2', REJILLA_FACTURAS)}>
      <div className="min-w-0 max-lg:order-1">
        {cuenta ? (
          <Link to={cuenta} className="block truncate text-base font-medium text-txt underline-offset-2 hover:underline" title={`Abrir la cuenta de ${cliente}`}>
            {cliente}
          </Link>
        ) : (
          <p className="truncate text-base font-medium text-txt">{cliente}</p>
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

      <div className="min-w-0 max-lg:order-4">
        <p className="truncate text-xs text-sub">
          <span className={cx('font-mono', !inv.number && 'lg:hidden')}>{inv.number ?? ''}</span>
          <span className="text-subtle lg:hidden">
            {inv.number && ' · '}
            {inv.status === 'issued' ? detalleEstado(inv) : fmtDate(inv.paid_at ?? fecha)}
          </span>
        </p>
        <p className={cx('tnum text-xs max-lg:hidden', inv.number ? 'text-subtle' : 'text-sub')}>{fmtDate(fecha)}</p>
      </div>

      <div className="flex min-w-0 flex-col items-start max-lg:order-5 max-lg:justify-self-end">
        <StatusBadge tone={estado === 'issued' && venceEnBreve(inv.effective_due_at) ? 'warn' : ESTADO_TONE[estado]} label={ESTADO_LABEL[estado]} />
        {detalle && <p className={cx('text-xs max-lg:hidden', estado === 'overdue' ? 'text-sub' : 'text-subtle')}>{detalle}</p>}
      </div>

      <p className={cx('whitespace-nowrap text-right text-sm font-semibold tnum max-lg:order-2', inv.status === 'void' ? 'text-subtle line-through' : 'text-txt')}>
        {fmtMoney(inv.total_cents, inv.currency)}
      </p>

      {/* El botón de la acción que toca: su columna en escritorio y, en Cobros, la última línea del móvil. */}
      <div className={cx('max-lg:order-6 max-lg:col-span-3 max-lg:mt-1 lg:text-right', !(conBoton && (inv.status === 'draft' || inv.status === 'issued')) && 'max-lg:hidden')}>
        {inv.status === 'draft' && (
          <Button size="sm" variant="secondary" onClick={() => acciones.emitir(inv)}>
            Emitir
          </Button>
        )}
        {inv.status === 'issued' && (
          <Button size="sm" variant="secondary" onClick={() => acciones.marcarCobrada(inv)}>
            Marcar como cobrada
          </Button>
        )}
      </div>

      <div className="flex items-center justify-end gap-1 max-lg:order-3 max-lg:row-span-2 max-lg:-my-1.5 max-lg:self-center">
        <a href={pdf} download className={cx(BOTON_ICONO, 'max-lg:hidden')} title={textoPdf} aria-label={`${textoPdf} (${inv.number ?? cliente})`}>
          <Download size={15} />
        </a>
        {/* Un borrador sin cuenta no tiene en escritorio nada más que su botón y su PDF. */}
        <div className={cx('relative', !emitida && !cuenta && 'lg:hidden')}>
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
          <Menu open={menu} onClose={() => setMenu(false)} className="w-[14.375rem]">
            {inv.status === 'draft' && (
              <MenuItem icon={<FileCheck size={14} />} onClick={elegir(() => acciones.emitir(inv))} className="max-sm:py-2.5 lg:hidden">
                Emitir
              </MenuItem>
            )}
            {inv.status === 'issued' && (
              <MenuItem icon={<Check size={14} />} onClick={elegir(() => acciones.marcarCobrada(inv))} className="max-sm:py-2.5 lg:hidden">
                Marcar como cobrada
              </MenuItem>
            )}
            {emitida && (
              <MenuItem icon={<Send size={14} />} onClick={elegir(() => acciones.enviar(inv))} className="max-sm:py-2.5">
                Enviar por correo al cliente
              </MenuItem>
            )}
            {conTarjeta && cobrable && (
              <MenuItem icon={<CreditCard size={14} />} onClick={elegir(() => acciones.crearEnlaceDePago(inv))} className="max-sm:py-2.5">
                Crear enlace de pago
              </MenuItem>
            )}
            {admiteCobroRetirado(inv) && (
              <MenuItem icon={<Landmark size={14} />} onClick={elegir(() => acciones.retirarCobro(inv))} className="max-sm:py-2.5">
                Registrar cobro retirado
              </MenuItem>
            )}
            <MenuItem icon={<Download size={14} />} onClick={elegir(() => descargar(pdf))} className="max-sm:py-2.5 lg:hidden">
              Descargar PDF
            </MenuItem>
            {cuenta && (
              <MenuItem icon={<ArrowUpRight size={14} />} onClick={elegir(() => navigate(cuenta))} className="max-sm:py-2.5">
                {inv.status === 'draft' ? 'Revisar en la cuenta' : 'Ver en la cuenta'}
              </MenuItem>
            )}
          </Menu>
        </div>
      </div>
    </div>
  );
}
