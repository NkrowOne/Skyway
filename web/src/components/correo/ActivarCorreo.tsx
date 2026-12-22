import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Mail } from 'lucide-react';
import { api } from '../../api';
import { MailOptions } from '../../types';
import { fmtBytes } from '../../utils';
import { avisoDnsCorreo } from '../DnsAutoResult';
import { Button, ErrorState, Field, Segmented, Skeleton, useToast } from '../ui';
import { AltaDominioCorreo, faltaPropiedad } from './comun';

/** Activación del correo de un proyecto: cliente nuevo, uno que ya existe o el anterior. */

type ActivateMode = 'create' | 'existing' | 'previous';

export function ActivateForm({
  projectId,
  projectName,
  isAdmin,
  suggestedDomains,
  onDone,
}: {
  projectId: string;
  projectName: string;
  isAdmin: boolean;
  /** Dominios de los servicios del proyecto: se pueden añadir en el mismo paso. */
  suggestedDomains: string[];
  onDone: () => void;
}) {
  const toast = useToast();
  // null: aún sin elegir (se propone recuperar el cliente anterior si se puede).
  const [chosenMode, setMode] = useState<ActivateMode | null>(null);
  // null: sin tocar; se usa el nombre que propone el servidor.
  const [editedName, setName] = useState<string | null>(null);
  const [planId, setPlanId] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [clientId, setClientId] = useState('');
  const [extraDomains, setExtraDomains] = useState<string[]>([]);

  const options = useQuery({
    queryKey: ['mailOptions', projectId],
    queryFn: () => api.get<MailOptions>(`/projects/${projectId}/mail/options`),
  });
  // Plan por defecto: el predeterminado de la instancia, en cuanto se conoce.
  const defaultPlanId = options.data?.defaultPlanId ?? options.data?.plans[0]?.id ?? '';
  useEffect(() => {
    if (defaultPlanId) setPlanId((p) => p || defaultPlanId);
  }, [defaultPlanId]);

  // Proyecto de una cuenta: el cliente es el de la cuenta y lleva su nombre.
  const workspace = options.data?.workspace ?? null;
  // La cuenta ya tiene cliente: activar el correo vincula el proyecto a él, sin más opciones.
  const workspaceClient = workspace?.client ?? null;
  const previousAvailable = !workspaceClient && !!options.data?.previous?.available;
  const mode: ActivateMode = workspaceClient ? 'create' : (chosenMode ?? (previousAvailable ? 'previous' : 'create'));
  const name = workspace ? (options.data?.defaultName ?? workspace.name) : (editedName ?? options.data?.defaultName ?? projectName);

  const activate = useMutation({
    mutationFn: async () => {
      await api.post(
        `/projects/${projectId}/mail/link`,
        mode === 'create'
          ? {
              mode,
              // En una cuenta, el nombre lo fija la cuenta: no se envía.
              name: workspace ? undefined : name.trim() || undefined,
              // Solo el administrador elige el plan; al propietario se le asigna el predeterminado.
              planId: options.data?.canChoosePlan ? planId || undefined : undefined,
              contactEmail: contactEmail.trim() || undefined,
            }
          : mode === 'existing'
            ? { mode, clientId }
            : { mode },
      );
      // Los dominios elegidos se añaden con el cliente ya creado. Si alguno
      // falla (lo tiene otro cliente, supera el plan), el correo queda activado
      // igualmente y se indica cuál.
      const added: string[] = [];
      const failed: string[] = [];
      // DNS automático en Cloudflare de cada alta (solo lo aplica Mailway si quien activa es administrador).
      const dns: { message: string; kind: 'ok' | 'err' | 'info' }[] = [];
      if (mode === 'create') {
        for (const domain of extraDomains.filter((d) => suggestedDomains.includes(d))) {
          try {
            const res = await api.post<AltaDominioCorreo>(`/projects/${projectId}/mail/domains`, { domain });
            added.push(domain);
            const aviso = avisoDnsCorreo(domain, res.cloudflare, res.cloudflareReason);
            if (aviso) dns.push(aviso);
          } catch (err) {
            failed.push(
              faltaPropiedad(err)
                ? `${domain}: es necesario comprobar que el dominio es tuyo. Añádelo en «Dominios» para ver el registro.`
                : `${domain}: ${(err as Error).message}`,
            );
          }
        }
      }
      return { added, failed, dns };
    },
    onSuccess: ({ added, failed, dns }) => {
      toast(
        mode === 'previous'
          ? 'Correo activado con el cliente anterior'
          : added.length === 0
            ? 'Correo activado en el proyecto'
            : `Correo activado en el proyecto con ${added.length === 1 ? 'el dominio' : 'los dominios'} ${added.join(', ')}`,
        'ok',
      );
      for (const f of failed) toast(`No se ha podido añadir el dominio ${f}`, 'err');
      // Un solo aviso para todos los dominios: la pila de avisos es corta.
      if (dns.length > 0) {
        const kind = dns.some((d) => d.kind === 'err') ? 'err' : dns.some((d) => d.kind === 'info') ? 'info' : 'ok';
        toast(dns.map((d) => d.message).join(' '), kind);
      }
      onDone();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (options.isLoading) return <Skeleton className="h-40 w-full rounded-lg" />;
  if (options.isError || !options.data) {
    return (
      <ErrorState
        compact
        title="No se han podido cargar los planes de correo"
        error={options.error}
        onRetry={() => options.refetch()}
        retrying={options.isFetching}
      />
    );
  }

  const { plans, clients, canChoosePlan, previous } = options.data;
  const assignedPlan = plans.find((p) => p.id === planId) ?? plans[0];
  const canSubmit =
    mode === 'create' ? !!workspace || name.trim().length >= 2 : mode === 'existing' ? !!clientId : previousAvailable;
  const modes: { key: ActivateMode; label: string }[] = [
    ...(previousAvailable ? [{ key: 'previous' as const, label: 'Recuperar cliente anterior' }] : []),
    { key: 'create', label: workspace ? 'Crear cliente de la cuenta' : 'Crear cliente nuevo' },
    ...(isAdmin ? [{ key: 'existing' as const, label: 'Vincular cliente existente' }] : []),
  ];
  const planLabel = (p: MailOptions['plans'][number]) =>
    `${p.name} · ${p.maxDomains} dominio(s), ${p.maxMailboxes} buzones de ${fmtBytes(p.mailboxQuotaMb * 1024 * 1024)}`;

  const dominiosSugeridos =
    suggestedDomains.length > 0 ? (
      <Field
        group
        label="Dominios de correo"
        hint="Dominios de los servicios del proyecto. Los seleccionados se añaden al activar el correo; podrás añadir otros después."
      >
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {suggestedDomains.map((d) => (
            <label key={d} className="flex min-w-0 items-center gap-2 text-sm text-sub">
              <input
                type="checkbox"
                className="h-4 w-4 shrink-0 accent-acc"
                checked={extraDomains.includes(d)}
                onChange={(e) => setExtraDomains((prev) => (e.target.checked ? [...prev, d] : prev.filter((x) => x !== d)))}
              />
              <span className="break-all font-mono text-xs text-txt">{d}</span>
            </label>
          ))}
        </div>
      </Field>
    ) : null;

  const enviar = (
    <div className="flex justify-end">
      <Button type="submit" loading={activate.isPending} disabled={!canSubmit}>
        <Mail size={14} /> Activar correo
      </Button>
    </div>
  );

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) activate.mutate();
      }}
    >
      {workspace && workspaceClient ? (
        <>
          <p className="text-sm leading-relaxed text-sub">
            Los proyectos de la cuenta «{workspace.name}» comparten un único cliente de correo en Mailway. Al activar el correo, este
            proyecto se vinculará al cliente <span className="font-semibold text-txt">{workspaceClient.name}</span>
            {workspaceClient.planName ? ` (plan ${workspaceClient.planName})` : ''} y utilizará sus dominios, buzones y plan.
          </p>
          {dominiosSugeridos}
          {enviar}
        </>
      ) : (
        <>
          <p className="text-sm leading-relaxed text-sub">
            {workspace
              ? `Al activar el correo se crea en Mailway el cliente de correo de la cuenta «${workspace.name}», que compartirán todos sus proyectos que activen el correo. Después podrás añadir tus dominios, crear buzones y conectarlos a los servicios.`
              : 'Al activar el correo se crea en Mailway un cliente para este proyecto. Después podrás añadir tus dominios, crear buzones y conectarlos a los servicios.'}
          </p>

          {modes.length > 1 && (
            <Segmented full label="Origen del cliente de correo" value={mode} onChange={setMode} options={modes} />
          )}

          {previous && !previous.available && (
            <p className="rounded-lg border border-warn/30 bg-warn/[.07] px-3 py-2 text-xs text-sub">
              {previous.reason ?? `No es posible recuperar el cliente anterior «${previous.clientName}».`} Si creas un cliente nuevo,
              los dominios del cliente anterior no se podrán añadir de nuevo mientras sigan dados de alta en Mailway.
            </p>
          )}

          {mode === 'previous' && previous ? (
            <p className="rounded-lg border border-line bg-bg px-3 py-2.5 text-sm text-sub">
              Se volverá a vincular el cliente <span className="font-semibold text-txt">{previous.clientName}</span>, que este proyecto
              utilizaba antes, con sus dominios, buzones y credenciales.
              {workspace ? ` Se convertirá en el cliente de correo de la cuenta «${workspace.name}» y tomará su nombre.` : ''}
            </p>
          ) : mode === 'create' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {workspace ? (
                <Field label="Nombre del cliente" hint="Es el de la cuenta: si la cuenta cambia de nombre, el cliente de correo también.">
                  <input className="input text-sub" readOnly value={name} />
                </Field>
              ) : (
                <Field label="Nombre del cliente" hint="Entre 2 y 80 caracteres.">
                  <input
                    className="input"
                    value={name}
                    minLength={2}
                    maxLength={80}
                    onChange={(e) => setName(e.target.value)}
                    required
                  />
                </Field>
              )}
              {canChoosePlan ? (
                <Field label="Plan de correo" hint={plans.length === 0 ? 'Mailway no tiene planes: se aplicará el predeterminado.' : undefined}>
                  <select className="input" value={planId} onChange={(e) => setPlanId(e.target.value)} disabled={plans.length === 0}>
                    {plans.map((p) => (
                      <option key={p.id} value={p.id}>
                        {planLabel(p)}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : (
                <Field label="Plan de correo" hint="Lo asigna el administrador de la plataforma.">
                  <input className="input text-sub" readOnly value={assignedPlan ? planLabel(assignedPlan) : 'Plan predeterminado de Mailway'} />
                </Field>
              )}
              <Field label="Correo electrónico de contacto" hint="Opcional. Mailway lo utiliza para los avisos del cliente.">
                <input
                  className="input"
                  type="email"
                  placeholder="contacto@tuempresa.com"
                  value={contactEmail}
                  onChange={(e) => setContactEmail(e.target.value)}
                />
              </Field>
              {dominiosSugeridos && <div className="sm:col-span-2">{dominiosSugeridos}</div>}
            </div>
          ) : (
            <Field
              label="Cliente de Mailway"
              hint={
                workspace
                  ? `Se convertirá en el cliente de correo de la cuenta «${workspace.name}» y tomará su nombre. Los clientes vinculados a otra cuenta, a otro proyecto o a otra integración no se pueden seleccionar.`
                  : 'Los clientes ya vinculados a otro proyecto o integración no se pueden seleccionar.'
              }
            >
              <select className="input" value={clientId} onChange={(e) => setClientId(e.target.value)}>
                <option value="">Selecciona un cliente…</option>
                {clients.map((c) => (
                  <option key={c.id} value={c.id} disabled={!c.available}>
                    {c.name}
                    {c.linkedTo ? ` (vinculado a ${c.linkedTo})` : ''}
                  </option>
                ))}
              </select>
            </Field>
          )}

          {enviar}
        </>
      )}
    </form>
  );
}
