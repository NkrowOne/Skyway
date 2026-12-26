import { Link } from 'react-router-dom';
import { UseQueryResult, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { CorreoAjustes } from '../../plataforma';
import { BillingAutomation, BillingProfileResponse } from '../../types';
import { cx } from '../../utils';
import { Field, NumberInput, Toggle, useFlash, useToast } from '../ui';
import { HitoImpago, hitosImpago, rutaContabilidad } from './contabilidad';
import { CLAVES } from './datos';
import { Carga, Cuerpo, ENLACE_TEXTO, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

type ConsultaAuto = UseQueryResult<{ automation: BillingAutomation }>;

function Opcion({
  titulo,
  children,
  activa,
  onChange,
  desactivada,
}: {
  titulo: string;
  children: React.ReactNode;
  activa: boolean;
  onChange: (v: boolean) => void;
  desactivada?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4 px-4 py-3.5 sm:px-5">
      <div className={cx('min-w-0', desactivada && 'opacity-60')}>
        <p className="text-sm font-medium text-txt">{titulo}</p>
        <div className="mt-0.5 max-w-xl text-xs leading-5 text-subtle">{children}</div>
      </div>
      <Toggle checked={activa} onChange={onChange} disabled={desactivada} label={titulo} />
    </div>
  );
}

/**
 * Cuánto hace Skyway sin intervención en cada ciclo. Cada opción dice qué pasa
 * y cuándo; por defecto genera el borrador pero no lo emite sin revisión.
 */
export function AjustesAutomatizacion({ q, correo }: { q: ConsultaAuto; correo?: CorreoAjustes }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const a = q.data?.automation;
  const { d, set, sucio, descartar } = useBorrador(a ? { autoGenerate: a.autoGenerate, autoIssue: a.autoIssue, emailOnIssue: a.emailOnIssue, emailOnPaid: a.emailOnPaid } : undefined);
  const [guardado, destello] = useFlash();

  const guardar = useMutation({
    mutationFn: async () => {
      if (!d || !a) return;
      // Solo viaja lo que ha cambiado: el servidor comprueba el correo saliente
      // al ACTIVAR el envío, y no debe hacerlo por guardar otra opción.
      const cambios: Partial<BillingAutomation> = {};
      if (d.autoGenerate !== a.autoGenerate) cambios.autoGenerate = d.autoGenerate;
      if (d.autoIssue !== a.autoIssue) cambios.autoIssue = d.autoIssue;
      if (d.emailOnIssue !== a.emailOnIssue) cambios.emailOnIssue = d.emailOnIssue;
      if (d.emailOnPaid !== a.emailOnPaid) cambios.emailOnPaid = d.emailOnPaid;
      await api.put('/billing/automation', cambios);
      await queryClient.invalidateQueries({ queryKey: CLAVES.automatizacion });
    },
    onSuccess: () => {
      destello();
      toast('Facturación automática guardada', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const sinCorreo = !!correo && !correo.ready;
  // Con Mailway elegido, lo que falta se arregla en Ajustes del panel.
  const dondeCorreo = correo?.transport === 'mailway' ? '/settings#correo' : rutaContabilidad('ajustes', { ancla: 'correo' });

  return (
    <Seccion
      id="automatizacion"
      titulo="Facturación automática"
      descripcion="Acciones que Skyway realiza automáticamente el día de cobro de cada cuenta. Se comprueba cada 10 minutos."
      estado={
        a
          ? a.autoGenerate && a.autoIssue
            ? { tone: 'ok', label: 'Automática' }
            : a.autoGenerate
              ? { tone: 'info', label: 'Borradores automáticos' }
              : { tone: 'neutral', label: 'Manual' }
          : null
      }
    >
      <Carga listo={!!d} consulta={q} alto="h-48">
        {d && (
          <>
            <div className="divide-y divide-line">
              <Opcion titulo="Generar el borrador de cada ciclo" activa={d.autoGenerate} onChange={(v) => set(v ? { autoGenerate: true } : { autoGenerate: false, autoIssue: false })}>
                El plan, las cuotas, el uso medido y los pagos únicos pendientes de la cuenta pasan a un borrador sin emitir.
              </Opcion>
              <Opcion titulo="Emitir las facturas sin revisión" activa={d.autoIssue} onChange={(v) => set({ autoIssue: v })} desactivada={!d.autoGenerate}>
                Numera y bloquea cada borrador en cuanto se genera. No se puede deshacer: una factura emitida solo se corrige con una rectificativa. Si está desactivado, cada
                borrador se revisa y se emite manualmente.
              </Opcion>
              <Opcion
                titulo="Enviar la factura al cliente al emitirla"
                activa={d.emailOnIssue}
                onChange={(v) => set({ emailOnIssue: v })}
                desactivada={sinCorreo && !d.emailOnIssue}
              >
                Envía el PDF al correo electrónico de facturación de la cuenta en cuanto se emite la factura.
              </Opcion>
              <Opcion titulo="Confirmar al cliente cada pago" activa={d.emailOnPaid} onChange={(v) => set({ emailOnPaid: v })} desactivada={sinCorreo && !d.emailOnPaid}>
                Al registrar un cobro, envía al correo de facturación «Hemos recibido tu pago», con la factura en PDF. Con una web o un correo nuevos no se envía: su primer mensaje ya
                lo confirma.
              </Opcion>
            </div>
            {sinCorreo && (
              <p className="border-t border-line px-4 py-2.5 text-xs leading-5 text-warn sm:px-5">
                Falta el correo saliente.{' '}
                <Link to={dondeCorreo} className={ENLACE_TEXTO}>
                  Configurar
                </Link>
              </p>
            )}
            <PieGuardar sucio={sucio} guardando={guardar.isPending} guardado={guardado} onGuardar={() => guardar.mutate()} onDescartar={descartar} />
          </>
        )}
      </Carga>
    </Seccion>
  );
}

const PUNTO: Record<HitoImpago['tone'], string> = { neutral: 'bg-subtle', warn: 'bg-warn', err: 'bg-err' };

/**
 * La vida de una factura que no se cobra, en días desde su emisión. Se dibuja
 * con los valores que hay en pantalla, así que al cambiar un plazo se ve al
 * momento en qué día cae cada paso.
 */
function Calendario({ hitos }: { hitos: HitoImpago[] }) {
  return (
    <ol className="grid sm:grid-cols-4">
      {hitos.map((h, i) => (
        <li key={h.titulo} className="flex gap-3 sm:block">
          <div className="flex flex-col items-center sm:flex-row" aria-hidden>
            <span className={cx('mt-1 h-2.5 w-2.5 shrink-0 rounded-full sm:mt-0', PUNTO[h.tone])} />
            {i < hitos.length - 1 && <span className="mt-1 w-px flex-1 bg-line2 sm:mt-0 sm:h-px sm:w-auto" />}
          </div>
          <div className="min-w-0 pb-4 sm:mt-2.5 sm:pb-0 sm:pr-4">
            <p className="text-xs font-semibold text-sub tnum">Día {h.dia}</p>
            <p className="mt-0.5 text-sm font-medium text-txt">{h.titulo}</p>
            <p className="mt-0.5 text-xs leading-5 text-subtle">{h.detalle}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Cuándo vence una factura y qué pasa si no se cobra. */
export function AjustesImpago({ perfil, q, correo }: { perfil: UseQueryResult<BillingProfileResponse>; q: ConsultaAuto; correo?: CorreoAjustes }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const p = perfil.data?.profile;
  const a = q.data?.automation;
  const { d, set, sucio, descartar } = useBorrador(
    p && a ? { plazo: p.paymentTermsDays, suspender: a.dunningGraceDays, cancelar: a.dunningCancelDays, avisar: a.emailOnOverdue, renovacion: a.emailOnRenewal, buzones: a.emailOnMailboxFull, tarjeta: a.cardRenewal, cuota: a.monthlyAutopay, domiciliacion: a.directDebit } : undefined,
  );
  const sinCorreo = !!correo && !correo.ready;
  const dondeCorreo = correo?.transport === 'mailway' ? '/settings#correo' : rutaContabilidad('ajustes', { ancla: 'correo' });
  const [guardado, destello] = useFlash();
  // La cancelación nunca puede ir antes que la suspensión.
  const invalido = !!d && d.cancelar < d.suspender;

  const guardar = useMutation({
    mutationFn: async () => {
      if (!d || !p || !a) return;
      // El plazo vive en el perfil y los días de impago, en la automatización:
      // cada uno va a su sitio, y solo si ha cambiado.
      if (d.plazo !== p.paymentTermsDays) await api.put('/billing/profile', { paymentTermsDays: d.plazo });
      // Solo viaja lo que ha cambiado: el servidor comprueba el correo saliente
      // al ACTIVAR el aviso, y no debe hacerlo por guardar un plazo.
      const cambios: Partial<BillingAutomation> = {};
      if (d.suspender !== a.dunningGraceDays || d.cancelar !== a.dunningCancelDays) {
        cambios.dunningGraceDays = d.suspender;
        cambios.dunningCancelDays = d.cancelar;
      }
      if (d.avisar !== a.emailOnOverdue) cambios.emailOnOverdue = d.avisar;
      if (d.renovacion !== a.emailOnRenewal) cambios.emailOnRenewal = d.renovacion;
      if (d.tarjeta !== a.cardRenewal) cambios.cardRenewal = d.tarjeta;
      if (d.cuota !== a.monthlyAutopay) cambios.monthlyAutopay = d.cuota;
      if (d.domiciliacion !== a.directDebit) cambios.directDebit = d.domiciliacion;
      if (d.buzones !== a.emailOnMailboxFull) cambios.emailOnMailboxFull = d.buzones;
      if (Object.keys(cambios).length > 0) await api.put('/billing/automation', cambios);
      // El plazo mueve el vencimiento de las facturas antiguas sin fecha propia.
      await Promise.all([CLAVES.perfil, CLAVES.automatizacion, CLAVES.resumen, CLAVES.facturas].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    },
    onSuccess: () => {
      destello();
      toast('Vencimiento e impago guardados', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Cada consulta se reintenta por separado: la que haya fallado.
  const consulta = perfil.isError ? perfil : q;

  return (
    <Seccion id="impago" titulo="Vencimiento e impago" descripcion="Cuántos días tiene el cliente para pagar y qué ocurre, paso a paso, si no lo hace.">
      <Carga listo={!!d} consulta={consulta} alto="h-56">
        {d && (
          <>
            <Cuerpo>
              <div className="grid gap-3.5 sm:grid-cols-3">
                <Field label="Plazo de pago" hint="Días desde la emisión hasta el vencimiento.">
                  <NumberInput className="input tnum" inputMode="numeric" min={0} max={365} value={d.plazo} onChange={(v) => set({ plazo: v })} />
                </Field>
                <Field label="Suspender el servicio" hint="Días de impago desde el vencimiento.">
                  <NumberInput className="input tnum" inputMode="numeric" min={0} max={365} value={d.suspender} onChange={(v) => set({ suspender: v })} />
                </Field>
                <Field label="Cancelar la cuenta" hint="Días de impago desde el vencimiento." error={invalido ? 'No puede ser anterior a la suspensión.' : null}>
                  <NumberInput className="input tnum" inputMode="numeric" min={0} max={365} value={d.cancelar} onChange={(v) => set({ cancelar: v })} aria-invalid={invalido} />
                </Field>
              </div>
              <div className="rounded-lg border border-line bg-surface2/40 px-4 py-4">
                <Calendario hitos={hitosImpago(d.plazo, d.suspender, Math.max(d.suspender, d.cancelar), d.avisar)} />
              </div>
            </Cuerpo>
            <div className="divide-y divide-line border-t border-line">
              <Opcion titulo="Avisar al cliente por correo" activa={d.avisar} onChange={(v) => set({ avisar: v })} desactivada={sinCorreo && !d.avisar}>
                Envía un correo a la dirección de facturación de la cuenta cuando la factura vence, cuando se suspende el servicio y cuando se cancela. Incluye el importe, el
                vencimiento y los datos para la transferencia. Si está desactivado, solo se crea el aviso en el panel
                y el servicio no se suspende ni se cancela de forma automática.
              </Opcion>
              <Opcion
                titulo="Recordar las renovaciones anuales"
                activa={d.renovacion}
                onChange={(v) => set({ renovacion: v })}
                desactivada={sinCorreo && !d.renovacion}
              >
                Envía un correo a la dirección de facturación 30 y 7 días antes de cada cuota anual (web, dominio y correo), con los servicios que se renuevan, el importe previsto
                y el enlace al Área de clientes. El recordatorio de 30 días incluye también la web, los buzones activos y las visitas del último año. El dominio comprado por Nubimio solo se renueva en el registrador cuando la renovación está cobrada.
              </Opcion>
              <Opcion
                titulo="Cobrar las renovaciones con la tarjeta guardada"
                activa={d.tarjeta}
                onChange={(v) => set(v ? { tarjeta: v } : { tarjeta: v, cuota: false, domiciliacion: false })}
                desactivada={(sinCorreo || !perfil.data?.stripe.hasSecretKey) && !d.tarjeta}
              >
                Al pagar, el cliente puede guardar su tarjeta. Cada año recibe un correo 30 días antes del cobro, y puede eliminarla cuando quiera. Actívalo solo cuando la política de privacidad publicada
                ya lo diga. Si el banco rechaza el cobro, el cliente paga con el enlace.
              </Opcion>
              <Opcion
                titulo="Cobrar la cuota mensual automáticamente"
                activa={d.cuota}
                onChange={(v) => set(v ? { cuota: v } : { cuota: v, domiciliacion: false })}
                desactivada={!d.tarjeta}
              >
                Si el cliente lo autoriza, cada factura mensual se cobra en su tarjeta 5 días después de enviársela. Una renovación anual o una subida de precio sin su aviso de 30 días no se cobra así.
              </Opcion>
              <Opcion
                titulo="Ofrecer la domiciliación bancaria"
                activa={d.domiciliacion}
                onChange={(v) => set({ domiciliacion: v })}
                desactivada={!d.cuota}
              >
                El cliente elige entre su tarjeta y su cuenta bancaria. Activa antes el adeudo directo SEPA en Stripe. El cobro tarda unos 6 días hábiles en confirmarse y el cliente puede devolverlo durante 8 semanas.
              </Opcion>
              <Opcion
                titulo="Avisar de los buzones casi llenos"
                activa={d.buzones}
                onChange={(v) => set({ buzones: v })}
                desactivada={sinCorreo && !d.buzones}
              >
                Envía un correo a la dirección de facturación cuando un buzón alcanza el 80 % y el 95 % de su espacio. Explica cómo liberar espacio.
              </Opcion>
            </div>
            {sinCorreo && (
              <p className="border-t border-line px-4 py-2.5 text-xs leading-5 text-warn sm:px-5">
                Falta el correo saliente.{' '}
                <Link to={dondeCorreo} className={ENLACE_TEXTO}>
                  Configurar
                </Link>
              </p>
            )}
            <PieGuardar
              sucio={sucio}
              guardando={guardar.isPending}
              guardado={guardado}
              invalido={invalido}
              onGuardar={() => guardar.mutate()}
              onDescartar={descartar}
              nota="El plazo se aplica a las facturas que se emitan a partir de ahora. Al cobrarse una factura vencida, el servicio se reactiva automáticamente; en una cuenta cancelada, solo la web y el correo."
            />
          </>
        )}
      </Carga>
    </Seccion>
  );
}
