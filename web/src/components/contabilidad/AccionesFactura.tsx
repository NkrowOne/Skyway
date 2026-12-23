import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api } from '../../api';
import { PaymentMethod } from '../../types';
import { fmtMoney } from '../../utils';
import { ConfirmModal, Segmented, useToast } from '../ui';
import { FacturaContable, clienteDe, importesDeCobro } from './contabilidad';
import { CobroRetirado } from './CobroRetirado';
import { useAutomatizacion, useRefrescarFacturas } from './datos';
import { ImporteCobrado } from './ImporteCobrado';

/*
 * Acciones sobre una factura desde las listas de «Contabilidad». Son las
 * mismas llamadas que hace la ficha de la cuenta (emitir, marcar como cobrada,
 * enviar por correo y crear el enlace de pago): aquí solo se reúnen para que
 * «Facturas» y «Cobros» las ofrezcan igual y con la misma confirmación.
 */

const FORMAS_DE_COBRO: { key: PaymentMethod; label: string }[] = [
  { key: 'bank_transfer', label: 'Transferencia' },
  { key: 'card', label: 'Tarjeta' },
  { key: 'cash', label: 'Efectivo' },
  { key: 'other', label: 'Otra' },
];

export interface AccionesFactura {
  emitir: (inv: FacturaContable) => void;
  marcarCobrada: (inv: FacturaContable) => void;
  enviar: (inv: FacturaContable) => void;
  crearEnlaceDePago: (inv: FacturaContable) => void;
  /** El banco ha devuelto al cliente el dinero de una factura pagada. */
  retirarCobro: (inv: FacturaContable) => void;
  /** Factura con un envío o un enlace de pago en curso, para apagar su menú mientras tanto. */
  enCurso: string | null;
  /** Diálogo de confirmación: se pinta una vez por lista. */
  dialogo: React.ReactNode;
}

export function useAccionesFactura(): AccionesFactura {
  const toast = useToast();
  const refrescar = useRefrescarFacturas();
  const automatizacion = useAutomatizacion();
  // Emitir y marcar como cobrada no tienen vuelta atrás: se confirman siempre.
  const [confirmando, setConfirmando] = useState<{ inv: FacturaContable; estado: 'issued' | 'paid' } | null>(null);
  const [forma, setForma] = useState<PaymentMethod>('bank_transfer');
  const [cobrado, setCobrado] = useState(0);
  const [retirando, setRetirando] = useState<FacturaContable | null>(null);

  const cambiar = useMutation({
    mutationFn: ({ inv, estado }: { inv: FacturaContable; estado: 'issued' | 'paid' }) =>
      api.patch(`/invoices/${inv.id}`, estado === 'paid' ? { status: 'paid', paymentMethod: forma, ...(cobrado > 0 ? { paidCents: cobrado } : {}) } : { status: 'issued' }),
    onSuccess: (_r, { inv, estado }) => {
      toast(estado === 'paid' ? 'Factura marcada como cobrada' : 'Factura emitida', 'ok');
      void refrescar(inv.workspace_id);
    },
    onError: (err: Error) => toast(err.message, 'err'),
    onSettled: () => setConfirmando(null),
  });

  const enviar = useMutation({
    mutationFn: (inv: FacturaContable) => api.post(`/invoices/${inv.id}/email`),
    onSuccess: () => toast('Factura enviada al cliente', 'ok'),
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const enlace = useMutation({
    mutationFn: (inv: FacturaContable) => api.post<{ url: string }>(`/invoices/${inv.id}/stripe-link`),
    onSuccess: (res, inv) => {
      // Tras la espera ya no hay gesto del usuario y el navegador suele bloquear
      // la pestaña nueva: se intenta, y el aviso lleva el enlace por si no abre.
      const ventana = window.open(res.url, '_blank', 'noopener');
      toast('Enlace de pago creado', 'ok', ventana ? undefined : { action: { label: 'Abrir enlace', onClick: () => window.open(res.url, '_blank', 'noopener') } });
      // Crear el enlace emite la factura si era un borrador.
      void refrescar(inv.workspace_id);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const inv = confirmando?.inv;
  const cobro = confirmando?.estado === 'paid';
  const importe = inv ? fmtMoney(cobro ? cobrado : inv.total_cents, inv.currency) : '';
  const dialogo = retirando ? (
    <CobroRetirado key={retirando.id} inv={retirando} onClose={() => setRetirando(null)} enviar={(f) => enviar.mutate(f)} />
  ) : (
    <ConfirmModal
      open={!!confirmando}
      onClose={() => setConfirmando(null)}
      onConfirm={() => confirmando && cambiar.mutate(confirmando)}
      title={cobro ? 'Marcar como cobrada' : 'Emitir la factura'}
      message={
        !inv
          ? ''
          : cobro
            ? `La factura ${inv.number ?? ''} de ${clienteDe(inv)} por ${importe} pasará a cobrada. Es un estado definitivo que no se puede deshacer.`
            : `Se emitirá la factura de ${clienteDe(inv)} por ${importe}. Al emitirla recibe número de serie y queda bloqueada: ya no podrá editarse ni eliminarse, solo corregirse mediante una factura rectificativa.${
                automatizacion.data?.automation.emailOnIssue ? ' Se enviará al cliente por correo electrónico.' : ''
              }`
      }
      confirmLabel={cobro ? 'Marcar como cobrada' : 'Emitir'}
      confirmVariant="primary"
      loading={cambiar.isPending}
    >
      {cobro && inv && <ImporteCobrado inv={inv} value={cobrado} onChange={setCobrado} />}
      {cobro && (
        <div className="mt-4">
          <p className="mb-1.5 text-xs font-medium text-sub">Forma de cobro</p>
          <Segmented options={FORMAS_DE_COBRO} value={forma} onChange={setForma} size="sm" full label="Forma de cobro" />
        </div>
      )}
    </ConfirmModal>
  );

  return {
    emitir: (f) => setConfirmando({ inv: f, estado: 'issued' }),
    marcarCobrada: (f) => {
      // Se propone la forma de cobro que ya constaba; si no, la habitual.
      setForma(FORMAS_DE_COBRO.some((o) => o.key === f.payment_method) ? (f.payment_method as PaymentMethod) : 'bank_transfer');
      setCobrado(importesDeCobro(f)[0]);
      setConfirmando({ inv: f, estado: 'paid' });
    },
    enviar: (f) => enviar.mutate(f),
    crearEnlaceDePago: (f) => enlace.mutate(f),
    retirarCobro: setRetirando,
    enCurso: (enviar.isPending ? enviar.variables?.id : enlace.isPending ? enlace.variables?.id : null) ?? null,
    dialogo,
  };
}
