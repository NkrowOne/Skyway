import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { INICIO_SERVICIOS, QuoteSettings, RecurringStart, inicioServicios } from '../../negocio';
import { useGuardarEnBarra } from '../ajustes/PaginaPestanas';
import { Dias, Fila, Grupo, TextoPlegado } from '../ajustes/Filas';
import { ErrorState, Segmented, Skeleton, Toggle, useToast } from '../ui';

/* Ajustes de los presupuestos (Área de clientes → Presupuestos): plazos y cobro, y sus textos. */

const AL_ACEPTAR: { key: QuoteSettings['onAccept']; label: string; texto: string }[] = [
  { key: 'draft', label: 'Crear borrador', texto: 'El sistema crea el borrador de la factura del pago al aceptar y te avisa. Tú revisas y emites la factura.' },
  { key: 'issue', label: 'Emitir factura', texto: 'Se crea y se emite la factura (y se envía si el envío automático está activo). Si faltan datos fiscales, queda como borrador.' },
  { key: 'none', label: 'No facturar', texto: 'No se crea factura en Skyway: el cliente solo ve las instrucciones de pago.' },
];

interface PresDraft {
  validDays: string;
  defaultIntro: string;
  defaultTerms: string;
  mailOnlyTerms: string;
  mailDomainTerms: string;
  mailTransferTerms: string;
  domainTerms: string;
  transferTerms: string;
  onAccept: QuoteSettings['onAccept'];
  reminderDays: string;
  defaultStart: RecurringStart;
  paymentReminderDays: string;
  cancelUnpaidDays: string;
  notifyEmail: string;
  autoQuoteUpgrades: boolean;
  acuseSolicitudes: boolean;
}

const aDraft = (s: QuoteSettings): PresDraft => ({
  ...s,
  validDays: String(s.validDays),
  reminderDays: String(s.reminderDays),
  defaultStart: s.defaultStart ?? 'on_payment',
  paymentReminderDays: String(s.paymentReminderDays ?? 3),
  cancelUnpaidDays: String(s.cancelUnpaidDays ?? 30),
  autoQuoteUpgrades: s.autoQuoteUpgrades === true,
  acuseSolicitudes: s.acuseSolicitudes === true,
});

type Texto = 'defaultIntro' | 'defaultTerms' | 'mailOnlyTerms' | 'mailDomainTerms' | 'mailTransferTerms' | 'domainTerms' | 'transferTerms';

const PREDETERMINADO = 'Texto predeterminado';

const TEXTOS: { key: Texto; titulo: string; ayuda?: string; vacio: string }[] = [
  { key: 'defaultIntro', titulo: 'Introducción', vacio: 'Sin introducción' },
  { key: 'defaultTerms', titulo: 'Condiciones generales', vacio: 'Sin condiciones' },
  { key: 'mailOnlyTerms', titulo: 'Condiciones de «Solo correo»', ayuda: 'En los presupuestos de correo sin web, en lugar de las condiciones generales.', vacio: PREDETERMINADO },
  { key: 'mailDomainTerms', titulo: 'Condiciones de «Solo correo» con dominio nuevo', vacio: PREDETERMINADO },
  { key: 'mailTransferTerms', titulo: 'Condiciones de «Solo correo» con traslado de dominio', ayuda: 'Para el cliente que traslada a Nubimio el dominio que ya tiene.', vacio: PREDETERMINADO },
  { key: 'domainTerms', titulo: 'Condiciones de un dominio nuevo', ayuda: 'Para clientes que ya tienen la web o el correo y solicitan otro dominio.', vacio: PREDETERMINADO },
  { key: 'transferTerms', titulo: 'Condiciones del traslado de un dominio', ayuda: 'Cuando el presupuesto solo incluye el traslado.', vacio: PREDETERMINADO },
];

export function AjustesPresupuestos() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['quote-settings'], queryFn: () => api.get<QuoteSettings>('/quotes/settings') });
  const [d, setD] = useState<PresDraft | null>(null);
  useEffect(() => {
    if (q.data) setD(aDraft(q.data));
  }, [q.data]);

  const validDays = Number(d?.validDays);
  const reminderDays = Number(d?.reminderDays);
  const paymentReminderDays = Number(d?.paymentReminderDays);
  const cancelUnpaidDays = Number(d?.cancelUnpaidDays);
  const errs = {
    validDays: Number.isInteger(validDays) && validDays >= 1 && validDays <= 365 ? null : 'Entre 1 y 365',
    reminderDays: Number.isInteger(reminderDays) && reminderDays >= 0 && reminderDays <= 60 ? null : 'Entre 0 y 60',
    paymentReminderDays: Number.isInteger(paymentReminderDays) && paymentReminderDays >= 0 && paymentReminderDays <= 60 ? null : 'Entre 0 y 60',
    cancelUnpaidDays: d?.cancelUnpaidDays.trim() && Number.isInteger(cancelUnpaidDays) && cancelUnpaidDays >= 0 && cancelUnpaidDays <= 365 ? null : 'Entre 0 y 365',
    notifyEmail: !d?.notifyEmail.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.notifyEmail.trim()) ? null : 'Correo electrónico no válido',
  };
  const valido = !errs.validDays && !errs.reminderDays && !errs.paymentReminderDays && !errs.cancelUnpaidDays && !errs.notifyEmail;
  const dirty = !!d && !!q.data && JSON.stringify(d) !== JSON.stringify(aDraft(q.data));

  const guardar = useMutation({
    mutationFn: () =>
      api.put<QuoteSettings>('/quotes/settings', {
        validDays,
        reminderDays,
        defaultIntro: d!.defaultIntro,
        defaultTerms: d!.defaultTerms,
        mailOnlyTerms: d!.mailOnlyTerms,
        mailDomainTerms: d!.mailDomainTerms,
        mailTransferTerms: d!.mailTransferTerms,
        domainTerms: d!.domainTerms,
        transferTerms: d!.transferTerms,
        onAccept: d!.onAccept,
        defaultStart: d!.defaultStart,
        paymentReminderDays,
        cancelUnpaidDays,
        notifyEmail: d!.notifyEmail.trim(),
        autoQuoteUpgrades: d!.autoQuoteUpgrades,
        acuseSolicitudes: d!.acuseSolicitudes,
      }),
    onSuccess: (r) => {
      if (r && typeof r === 'object' && 'validDays' in r) queryClient.setQueryData(['quote-settings'], r);
      queryClient.invalidateQueries({ queryKey: ['quote-settings'] });
      toast('Ajustes de presupuestos guardados', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const set = (patch: Partial<PresDraft>) => setD((prev) => (prev ? { ...prev, ...patch } : prev));

  useGuardarEnBarra({ pendiente: dirty, valido, guardando: guardar.isPending, guardar: () => guardar.mutate(), descartar: () => setD(aDraft(q.data!)) });

  return (
    <section id="presupuestos" className="flex scroll-mt-20 flex-col gap-5">
      {q.isError ? (
        <div className="card">
          <ErrorState compact title="No se han podido cargar los ajustes de presupuestos" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
        </div>
      ) : !d ? (
        <div className="card p-4" aria-busy>
          <Skeleton className="h-40 w-full" />
        </div>
      ) : (
        <>
          <div className="card">
            <div className="border-b border-line px-4 py-3">
              <h2 className="text-base font-semibold">Plazos y cobro</h2>
              <p className="mt-0.5 text-xs text-subtle">Valores por defecto de los presupuestos nuevos.</p>
            </div>
            <Grupo titulo="Antes de aceptar">
              <Fila titulo="Validez del presupuesto" error={errs.validDays}>
                <Dias etiqueta="Validez (días)" valor={d.validDays} onChange={(v) => set({ validDays: v })} error={!!errs.validDays} />
              </Fila>
              <Fila titulo="Recordatorio antes de que caduque" ayuda="Días antes. 0 = sin recordatorio." error={errs.reminderDays}>
                <Dias etiqueta="Recordatorio (días antes)" valor={d.reminderDays} onChange={(v) => set({ reminderDays: v })} error={!!errs.reminderDays} />
              </Fila>
            </Grupo>
            <Grupo titulo="Al aceptar el cliente">
              <Fila apilada titulo="Factura" ayuda={AL_ACEPTAR.find((o) => o.key === d.onAccept)?.texto}>
                <Segmented size="sm" label="Al aceptar el cliente" value={d.onAccept} onChange={(k) => set({ onAccept: k })} options={AL_ACEPTAR.map((o) => ({ key: o.key, label: o.label }))} />
              </Fila>
              <Fila apilada titulo="Inicio de las cuotas y los servicios" ayuda={`Cada presupuesto puede cambiarlo. ${inicioServicios(d.defaultStart).texto}`}>
                <Segmented size="sm" label="Inicio de las cuotas y los servicios" value={d.defaultStart} onChange={(k) => set({ defaultStart: k })} options={INICIO_SERVICIOS.map((o) => ({ key: o.key, label: o.label }))} />
              </Fila>
            </Grupo>
            <Grupo titulo="Si no paga">
              <Fila titulo="Recordar el pago" ayuda="Días tras aceptar. El recordatorio se repite a la semana. 0 = sin recordatorio." error={errs.paymentReminderDays}>
                <Dias etiqueta="Recordar el pago (días)" valor={d.paymentReminderDays} onChange={(v) => set({ paymentReminderDays: v })} error={!!errs.paymentReminderDays} />
              </Fila>
              <Fila titulo="Cancelar el pedido sin pagar" ayuda="Días tras aceptar. Debe coincidir con las condiciones del presupuesto. 0 = no cancelar." error={errs.cancelUnpaidDays}>
                <Dias etiqueta="Cancelar el pedido sin pagar (días)" valor={d.cancelUnpaidDays} onChange={(v) => set({ cancelUnpaidDays: v })} error={!!errs.cancelUnpaidDays} />
              </Fila>
            </Grupo>
            <Grupo titulo="Avisos y automatismos">
              <Fila titulo="Preparar el presupuesto de una ampliación" ayuda="Automáticamente, con los precios del catálogo. Sin este ajuste, la petición espera en «Solicitudes».">
                <Toggle checked={d.autoQuoteUpgrades} onChange={(v) => set({ autoQuoteUpgrades: v })} label="Preparar el presupuesto automáticamente cuando el cliente solicita una ampliación" />
              </Fila>
              <Fila titulo="Confirmar las solicitudes de la web" ayuda="Por correo. Uno al día por dirección y 20 por hora, como máximo.">
                <Toggle checked={d.acuseSolicitudes} onChange={(v) => set({ acuseSolicitudes: v })} label="Confirmar por correo las solicitudes del formulario de la web" />
              </Fila>
              <Fila apilada titulo="Correo de avisos" ayuda="Vacío = el del perfil fiscal." error={errs.notifyEmail}>
                <input className="input w-full sm:w-72" type="email" autoCapitalize="none" aria-label="Correo de avisos" value={d.notifyEmail} onChange={(e) => set({ notifyEmail: e.target.value })} aria-invalid={!!errs.notifyEmail} />
              </Fila>
            </Grupo>
          </div>
          <div className="card">
            <div className="border-b border-line px-4 py-3">
              <h2 className="text-base font-semibold">Textos del presupuesto</h2>
              <p className="mt-0.5 text-xs text-subtle">Pulsa uno para leerlo o cambiarlo.</p>
            </div>
            <div className="divide-y divide-line">
              {TEXTOS.map((t) => (
                <TextoPlegado key={t.key} titulo={t.titulo} ayuda={t.ayuda} vacio={t.vacio} valor={d[t.key]} onChange={(v) => set({ [t.key]: v })} />
              ))}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
