import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertTriangle, Bot, Building2, Check, CheckCircle2, Mail, UserRound, XCircle } from 'lucide-react';
import { api } from '../../api';
import { COUNTRY_OPTIONS, DEFAULT_COUNTRY } from '../../countries';
import { MailPlan, MailwayConfigView, Plan } from '../../types';
import { OnboardInput, OnboardResponse, dinero, parseEuros } from '../../negocio';
import { cx } from '../../utils';
import { Button, CopyButton, Field, Modal, Toggle } from '../ui';

/*
 * Alta de cliente en un paso: la cuenta y, si se quiere, su usuario
 * propietario, su correo en Mailway y una clave de IA, todo en una sola
 * petición (`POST /api/clients/onboard`). Un paso opcional que falla no deshace
 * la cuenta: el servidor lo devuelve en `warnings` y aquí se enseña.
 */

interface Datos {
  name: string;
  taxId: string;
  address: string;
  country: string;
  billingEmail: string;
  contactName: string;
  contactPhone: string;
  planId: string;
  billingDay: string;
  notes: string;
  ownerOn: boolean;
  ownerEmail: string;
  sendWelcome: boolean;
  mailOn: boolean;
  mailPlanId: string;
  aiOn: boolean;
  aiKeyName: string;
  aiBudget: string;
  aiRpm: string;
}

const VACIO: Datos = {
  name: '',
  taxId: '',
  address: '',
  country: DEFAULT_COUNTRY,
  billingEmail: '',
  contactName: '',
  contactPhone: '',
  planId: '',
  billingDay: '1',
  notes: '',
  ownerOn: true,
  ownerEmail: '',
  sendWelcome: true,
  mailOn: false,
  mailPlanId: '',
  aiOn: false,
  aiKeyName: 'Principal',
  aiBudget: '',
  aiRpm: '',
};

const PASOS = ['Cuenta', 'Acceso', 'Servicios', 'Revisar'] as const;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function errores(d: Datos, paso: number): Record<string, string> {
  const e: Record<string, string> = {};
  if (paso >= 0) {
    if (!d.name.trim()) e.name = 'Indica el nombre del cliente';
    if (d.billingEmail.trim() && !EMAIL.test(d.billingEmail.trim())) e.billingEmail = 'Correo electrónico no válido';
    const dia = Number(d.billingDay);
    if (!Number.isInteger(dia) || dia < 1 || dia > 28) e.billingDay = 'Entre 1 y 28';
  }
  if (paso >= 1 && d.ownerOn && !EMAIL.test(d.ownerEmail.trim())) e.ownerEmail = 'Indica un correo electrónico válido';
  if (paso >= 2 && d.aiOn) {
    if (d.aiBudget.trim() && parseEuros(d.aiBudget) == null) e.aiBudget = 'Importe no válido';
    if (d.aiRpm.trim() && !(Number.isInteger(Number(d.aiRpm)) && Number(d.aiRpm) > 0)) e.aiRpm = 'Número entero mayor que 0';
  }
  return e;
}

function cuerpo(d: Datos): OnboardInput {
  const opt = (s: string) => (s.trim() ? s.trim() : undefined);
  const body: OnboardInput = {
    account: {
      name: d.name.trim(),
      taxId: opt(d.taxId),
      address: opt(d.address),
      country: d.country,
      billingEmail: opt(d.billingEmail),
      contactName: opt(d.contactName),
      contactPhone: opt(d.contactPhone),
      planId: d.planId || undefined,
      billingDay: Number(d.billingDay) || 1,
      notes: opt(d.notes),
    },
  };
  if (d.ownerOn) body.owner = { email: d.ownerEmail.trim(), sendWelcome: d.sendWelcome };
  if (d.mailOn) body.mail = { planId: d.mailPlanId || undefined };
  if (d.aiOn)
    body.ai = {
      keyName: opt(d.aiKeyName),
      budgetCentsMonth: d.aiBudget.trim() ? parseEuros(d.aiBudget) : null,
      rateLimitRpm: d.aiRpm.trim() ? Number(d.aiRpm) : null,
    };
  return body;
}

export function AltaClienteModal({ open, onClose, defaultPlanId }: { open: boolean; onClose: () => void; defaultPlanId?: string }) {
  // Se remonta en cada apertura: el asistente empieza siempre en blanco.
  return open ? <Asistente onClose={onClose} defaultPlanId={defaultPlanId} /> : null;
}

function Asistente({ onClose, defaultPlanId }: { onClose: () => void; defaultPlanId?: string }) {
  const queryClient = useQueryClient();
  const [paso, setPaso] = useState(0);
  const [d, setD] = useState<Datos>(() => ({ ...VACIO, planId: defaultPlanId ?? '' }));
  const [mostrarErrores, setMostrarErrores] = useState(false);
  const [resultado, setResultado] = useState<OnboardResponse | null>(null);

  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api.get<{ plans: Plan[] }>('/plans'), staleTime: 60_000 });
  const mailway = useQuery({ queryKey: ['mailwayConfig'], queryFn: () => api.get<MailwayConfigView>('/mailway/config'), staleTime: 60_000 });
  const mailPlans = useQuery({
    queryKey: ['mailwayPlans'],
    queryFn: () => api.get<{ plans: MailPlan[]; defaultPlanId: string | null }>('/mailway/plans'),
    enabled: !!mailway.data?.configured,
    staleTime: 60_000,
    retry: false,
  });

  const set = (patch: Partial<Datos>) => setD((prev) => ({ ...prev, ...patch }));
  const errs = mostrarErrores ? errores(d, paso) : {};
  const sucio = JSON.stringify(d) !== JSON.stringify({ ...VACIO, planId: defaultPlanId ?? '' });

  const crear = useMutation({
    mutationFn: () => api.post<OnboardResponse>('/clients/onboard', cuerpo(d)),
    onSuccess: (r) => {
      setResultado(r);
      queryClient.invalidateQueries({ queryKey: ['workspaces'] });
    },
  });

  const siguiente = () => {
    const e = errores(d, paso);
    if (Object.keys(e).length > 0) {
      setMostrarErrores(true);
      return;
    }
    setMostrarErrores(false);
    if (paso < PASOS.length - 1) setPaso(paso + 1);
    else crear.mutate();
  };

  const mailConfigurado = !!mailway.data?.configured;

  if (resultado) {
    return (
      <Modal open onClose={onClose} title="Cliente dado de alta" wide>
        <Resultado r={resultado} datos={d} onClose={onClose} />
      </Modal>
    );
  }

  return (
    <Modal open onClose={onClose} title="Alta rápida sin presupuesto" wide dirty={sucio && !crear.isPending}>
      <ol className="mb-5 flex items-center gap-1.5" aria-label="Pasos">
        {PASOS.map((p, i) => (
          <li key={p} className="flex min-w-0 flex-1 items-center gap-1.5" aria-current={i === paso ? 'step' : undefined}>
            <span
              className={cx(
                'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-micro font-semibold tnum',
                i < paso ? 'border-acc bg-acc text-bg' : i === paso ? 'border-acc text-acc-soft' : 'border-line text-subtle',
              )}
            >
              {i < paso ? <Check size={11} aria-hidden /> : i + 1}
            </span>
            <span className={cx('truncate text-xs', i === paso ? 'font-semibold text-txt' : 'text-subtle max-sm:hidden')}>{p}</span>
            {i < PASOS.length - 1 && <span aria-hidden className="h-px min-w-2 flex-1 bg-line" />}
          </li>
        ))}
      </ol>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          siguiente();
        }}
        className="flex flex-col gap-3.5"
      >
        {paso === 0 && (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Nombre del cliente" error={errs.name} hint="Empresa o persona. Por ejemplo: Acme S.L.">
                <input className="input" value={d.name} onChange={(e) => set({ name: e.target.value })} autoFocus aria-invalid={!!errs.name} />
              </Field>
              <Field label="NIF / CIF" hint="Opcional. Necesario para emitir facturas completas.">
                <input className="input" value={d.taxId} onChange={(e) => set({ taxId: e.target.value })} />
              </Field>
              <Field label="Persona de contacto">
                <input className="input" value={d.contactName} onChange={(e) => set({ contactName: e.target.value })} />
              </Field>
              <Field label="Teléfono">
                <input className="input" type="tel" value={d.contactPhone} onChange={(e) => set({ contactPhone: e.target.value })} />
              </Field>
              <Field label="Correo electrónico de facturación" error={errs.billingEmail} hint="Opcional">
                <input
                  className="input"
                  type="email"
                  autoCapitalize="none"
                  value={d.billingEmail}
                  onChange={(e) => set({ billingEmail: e.target.value, ownerEmail: d.ownerEmail === d.billingEmail ? e.target.value : d.ownerEmail })}
                  aria-invalid={!!errs.billingEmail}
                />
              </Field>
              <Field label="País">
                <select className="input" value={d.country} onChange={(e) => set({ country: e.target.value })}>
                  {COUNTRY_OPTIONS.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Field label="Domicilio fiscal">
              <textarea className="input min-h-14" value={d.address} onChange={(e) => set({ address: e.target.value })} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_120px]">
              <Field label="Plan" hint="Recursos incluidos y precio; se puede ajustar después.">
                <select className="input" value={d.planId} onChange={(e) => set({ planId: e.target.value })}>
                  <option value="">Sin plan (cuota mínima)</option>
                  {(plans.data?.plans ?? [])
                    .filter((p) => !p.archived)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} · {p.price_cents === 0 ? 'sin coste' : dinero(p.price_cents, p.currency)}
                      </option>
                    ))}
                </select>
              </Field>
              <Field label="Día de cobro" error={errs.billingDay} hint="1–28">
                <input className="input tnum" inputMode="numeric" value={d.billingDay} onChange={(e) => set({ billingDay: e.target.value })} aria-invalid={!!errs.billingDay} />
              </Field>
            </div>
            <Field label="Notas internas" hint="Opcional. Solo las ve la administración.">
              <textarea className="input min-h-14" value={d.notes} onChange={(e) => set({ notes: e.target.value })} />
            </Field>
          </>
        )}

        {paso === 1 && (
          <>
            <Interruptor
              icon={<UserRound size={16} />}
              titulo="Crear el usuario propietario"
              texto="El cliente accede al panel y al Área de clientes con este correo. La contraseña se genera aleatoriamente y no se comunica: el acceso se realiza mediante un enlace."
              checked={d.ownerOn}
              onChange={(v) => set({ ownerOn: v, ownerEmail: v && !d.ownerEmail ? d.billingEmail : d.ownerEmail })}
            />
            {d.ownerOn && (
              <div className="flex flex-col gap-3.5 pl-0 sm:pl-9">
                <Field label="Correo electrónico del propietario" error={errs.ownerEmail}>
                  <input
                    className="input"
                    type="email"
                    autoCapitalize="none"
                    value={d.ownerEmail}
                    onChange={(e) => set({ ownerEmail: e.target.value })}
                    aria-invalid={!!errs.ownerEmail}
                    autoFocus
                  />
                </Field>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-acc" checked={d.sendWelcome} onChange={(e) => set({ sendWelcome: e.target.checked })} />
                  <span>
                    Enviar el correo de bienvenida
                    <span className="block text-xs text-subtle">Con el enlace para acceder al Área de clientes. Necesita el correo saliente configurado.</span>
                  </span>
                </label>
              </div>
            )}
          </>
        )}

        {paso === 2 && (
          <>
            <Interruptor
              icon={<Mail size={16} />}
              titulo="Correo profesional (Mailway)"
              texto={
                mailConfigurado
                  ? 'Crea el cliente de correo en Mailway para esta cuenta, o enlaza el que ya exista con su nombre.'
                  : 'Mailway no está conectado. Conéctalo en Ajustes → Correo (Mailway) para activar este paso.'
              }
              checked={d.mailOn && mailConfigurado}
              disabled={!mailConfigurado}
              onChange={(v) => set({ mailOn: v, mailPlanId: v && !d.mailPlanId ? (mailPlans.data?.defaultPlanId ?? '') : d.mailPlanId })}
            />
            {d.mailOn && mailConfigurado && (
              <div className="sm:pl-9">
                <Field label="Plan de correo" hint={mailPlans.isError ? 'No se han podido cargar los planes de Mailway; se usará el plan por defecto.' : undefined}>
                  <select className="input" value={d.mailPlanId} onChange={(e) => set({ mailPlanId: e.target.value })}>
                    <option value="">Plan por defecto</option>
                    {(mailPlans.data?.plans ?? []).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} · {p.maxMailboxes} buzones, {p.maxDomains} dominios
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            )}
            <div className="border-t border-line" />
            <Interruptor
              icon={<Bot size={16} />}
              titulo="Clave de IA"
              texto="Crea una clave para el gateway de IA de la cuenta. El secreto se muestra una sola vez al terminar."
              checked={d.aiOn}
              onChange={(v) => set({ aiOn: v })}
            />
            {d.aiOn && (
              <div className="grid gap-3 sm:grid-cols-3 sm:pl-9">
                <Field label="Nombre de la clave">
                  <input className="input" value={d.aiKeyName} onChange={(e) => set({ aiKeyName: e.target.value })} />
                </Field>
                <Field label="Presupuesto mensual (€)" error={errs.aiBudget} hint="Vacío = sin límite">
                  <input className="input tnum" inputMode="decimal" value={d.aiBudget} onChange={(e) => set({ aiBudget: e.target.value })} aria-invalid={!!errs.aiBudget} placeholder="50,00" />
                </Field>
                <Field label="Peticiones por minuto" error={errs.aiRpm} hint="Vacío = el valor por defecto">
                  <input className="input tnum" inputMode="numeric" value={d.aiRpm} onChange={(e) => set({ aiRpm: e.target.value })} aria-invalid={!!errs.aiRpm} />
                </Field>
              </div>
            )}
          </>
        )}

        {paso === 3 && <Revision d={d} plans={plans.data?.plans ?? []} mailPlans={mailPlans.data?.plans ?? []} />}

        {crear.isError && (
          <p role="alert" className="rounded-lg border border-err/30 bg-err/[.08] px-3 py-2 text-sm text-err">
            {(crear.error as Error).message}
          </p>
        )}

        <div className="mt-1.5 flex items-center justify-between gap-2">
          <Button variant="ghost" onClick={() => (paso === 0 ? onClose() : setPaso(paso - 1))} disabled={crear.isPending}>
            {paso === 0 ? 'Cancelar' : 'Atrás'}
          </Button>
          <Button type="submit" loading={crear.isPending}>
            {paso < PASOS.length - 1 ? 'Siguiente' : 'Dar de alta'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Interruptor({
  icon,
  titulo,
  texto,
  checked,
  onChange,
  disabled,
}: {
  icon: React.ReactNode;
  titulo: string;
  texto: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className={cx('flex items-start gap-3', disabled && 'opacity-70')}>
      <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-line bg-surface2 text-acc-soft">{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-txt">{titulo}</p>
        <p className="mt-0.5 text-xs leading-5 text-subtle">{texto}</p>
      </div>
      <Toggle checked={checked} onChange={onChange} disabled={disabled} label={titulo} />
    </div>
  );
}

function Fila({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:gap-4">
      <dt className="shrink-0 text-xs text-subtle sm:w-40">{label}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
    </div>
  );
}

function Revision({ d, plans, mailPlans }: { d: Datos; plans: Plan[]; mailPlans: MailPlan[] }) {
  const plan = plans.find((p) => p.id === d.planId);
  const mailPlan = mailPlans.find((p) => p.id === d.mailPlanId);
  const budget = d.aiBudget.trim() ? parseEuros(d.aiBudget) : null;
  return (
    <>
      <p className="text-sm text-sub">Revisa los datos. Al pulsar «Dar de alta» se crea todo en una sola operación.</p>
      <dl className="divide-y divide-line rounded-lg border border-line">
        <Fila label="Cuenta">
          {d.name}
          {d.taxId && <span className="text-subtle"> · {d.taxId}</span>}
        </Fila>
        <Fila label="Contacto">{[d.contactName, d.contactPhone, d.billingEmail].filter(Boolean).join(' · ') || '—'}</Fila>
        <Fila label="Plan">{plan ? plan.name : 'Sin plan'} · cobro el día {d.billingDay}</Fila>
        <Fila label="Usuario propietario">
          {d.ownerOn ? `${d.ownerEmail.trim()}${d.sendWelcome ? ', con correo de bienvenida' : ', sin correo de bienvenida'}` : 'No se crea'}
        </Fila>
        <Fila label="Correo (Mailway)">{d.mailOn ? (mailPlan ? `Plan ${mailPlan.name}` : 'Plan por defecto') : 'No se activa'}</Fila>
        <Fila label="Clave de IA">
          {d.aiOn ? `«${d.aiKeyName.trim() || 'Principal'}»${budget != null ? `, hasta ${dinero(budget)} al mes` : ', sin límite mensual'}` : 'No se crea'}
        </Fila>
      </dl>
    </>
  );
}

function Resultado({ r, datos, onClose }: { r: OnboardResponse; datos: Datos; onClose: () => void }) {
  const ok = (bien: boolean, texto: React.ReactNode, detalle?: React.ReactNode) => (
    <li className="flex items-start gap-2.5 px-3 py-2.5">
      {bien ? <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-ok" aria-hidden /> : <XCircle size={16} className="mt-0.5 shrink-0 text-err" aria-hidden />}
      <span className="min-w-0 text-sm">
        {texto}
        {detalle && <span className="mt-0.5 block break-words text-xs text-subtle">{detalle}</span>}
      </span>
    </li>
  );
  return (
    <div className="flex flex-col gap-4">
      <ul className="divide-y divide-line rounded-lg border border-line">
        {ok(
          true,
          <>
            Cuenta <span className="font-semibold">{r.workspace.name}</span> creada
          </>,
        )}
        {datos.ownerOn &&
          (r.owner
            ? ok(
                true,
                r.owner.created ? `Usuario propietario ${r.owner.email} creado` : `Se ha asignado el usuario existente ${r.owner.email}`,
                datos.sendWelcome ? (r.welcomeSent ? 'Correo de bienvenida enviado.' : 'No se ha enviado el correo de bienvenida.') : undefined,
              )
            : ok(false, 'No se ha creado el usuario propietario'))}
        {datos.mailOn && r.mail && ok(r.mail.ok, r.mail.ok ? 'Correo activado en Mailway' : 'No se ha podido activar el correo', r.mail.error)}
        {datos.aiOn && ok(!!r.aiKey, r.aiKey ? 'Clave de IA creada' : 'No se ha creado la clave de IA')}
      </ul>

      {r.aiKey && (
        <div className="rounded-lg border border-warn/30 bg-warn/[.08] p-3">
          <p className="flex items-center gap-1.5 text-sm font-medium text-txt">
            <AlertTriangle size={14} className="text-warn" aria-hidden /> Copia la clave ahora: no se volverá a mostrar
          </p>
          <div className="mt-2 flex items-center gap-1 rounded-md border border-line bg-surface pl-3">
            <code className="min-w-0 flex-1 break-all py-2 font-mono text-xs text-txt">{r.aiKey.key}</code>
            <CopyButton value={r.aiKey.key} title="Copiar clave" />
          </div>
        </div>
      )}

      {r.warnings.length > 0 && (
        <div className="rounded-lg border border-warn/30 bg-warn/[.06] p-3">
          <p className="mb-1.5 text-sm font-medium">Avisos</p>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-xs leading-5 text-sub">
            {r.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Cerrar
        </Button>
        <Link
          to={`/workspaces/${r.workspace.id}`}
          onClick={onClose}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-acc px-4 text-sm font-semibold text-bg hover:bg-white"
        >
          <Building2 size={14} /> Ir a la cuenta
        </Link>
      </div>
    </div>
  );
}
