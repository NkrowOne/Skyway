import { UseQueryResult, useQuery } from '@tanstack/react-query';
import { api } from '../../api';
import { BillingProfileResponse, Workspace } from '../../types';
import { CopyButton, Field, useFlash } from '../ui';
import { formatearIban, ibanValido, limpiarIban } from './contabilidad';
import { useGuardarPerfil } from './datos';
import { Carga, Cuerpo, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

/** Cómo se dice si la clave guardada es de pruebas o real. */
const MODO_CLAVE = { test: ', de pruebas: no cobra dinero real', live: ', en modo real', unknown: '' } as const;

type Consulta = UseQueryResult<BillingProfileResponse>;

/** La cuenta bancaria que el cliente ve para pagar por transferencia. */
export function AjustesBanco({ q }: { q: Consulta }) {
  const p = q.data?.profile;
  const { d, set, sucio, descartar } = useBorrador(
    p ? { iban: p.iban, accountHolder: p.accountHolder ?? '', bic: p.bic, bankName: p.bankName } : undefined,
  );
  const guardar = useGuardarPerfil('Datos bancarios guardados');
  const [guardado, destello] = useFlash();
  // Vacío se puede guardar (no se cobra por transferencia); escrito, tiene que ser un IBAN de verdad.
  const ibanMal = !!d && !!limpiarIban(d.iban) && !ibanValido(d.iban);

  return (
    <Seccion
      id="banco"
      titulo="Cobro por transferencia"
      descripcion="El cliente ve estos datos en la factura y al aceptar un presupuesto."
      estado={p ? (p.iban.trim() ? { tone: 'ok', label: 'Configurado' } : { tone: 'warn', label: 'Falta el IBAN' }) : null}
    >
      <Carga listo={!!d} consulta={q} alto="h-40">
        {d && (
          <>
            <Cuerpo>
              <Field label="IBAN" error={ibanMal ? 'El IBAN no es válido. Revisa que no falte ni sobre ninguna cifra.' : null}>
                <input
                  className="input font-mono"
                  value={d.iban}
                  onChange={(e) => set({ iban: e.target.value })}
                  // Al salir se agrupa de cuatro en cuatro, como viene impreso: así se coteja mejor.
                  onBlur={() => {
                    if (ibanValido(d.iban)) set({ iban: formatearIban(d.iban) });
                  }}
                  placeholder="ES91 2100 0418 4502 0005 1332"
                  aria-invalid={ibanMal}
                  autoCapitalize="characters"
                  spellCheck={false}
                />
              </Field>
              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field label="Titular de la cuenta" hint="Si se deja vacío, se usa la razón social.">
                  <input className="input" value={d.accountHolder} onChange={(e) => set({ accountHolder: e.target.value })} placeholder={p?.companyName || 'Razón social'} />
                </Field>
                <Field label="Banco">
                  <input className="input" value={d.bankName} onChange={(e) => set({ bankName: e.target.value })} />
                </Field>
                <Field label="BIC o SWIFT" hint="Solo es necesario para transferencias desde fuera de la zona SEPA.">
                  <input className="input font-mono" value={d.bic} onChange={(e) => set({ bic: e.target.value })} autoCapitalize="characters" spellCheck={false} />
                </Field>
              </div>
            </Cuerpo>
            <PieGuardar
              sucio={sucio}
              guardando={guardar.isPending}
              guardado={guardado}
              invalido={ibanMal}
              onGuardar={() => guardar.mutate({ ...d, iban: ibanValido(d.iban) ? formatearIban(d.iban) : d.iban.trim() }, { onSuccess: destello })}
              onDescartar={descartar}
            />
          </>
        )}
      </Carga>
    </Seccion>
  );
}

interface BorradorStripe {
  /** Claves nuevas; vacías significan «no cambiar las guardadas». */
  secreta: string;
  webhook: string;
  publicable: string;
  /** Cuentas que pueden pagar mientras la clave es de pruebas. */
  cuentasPrueba: string[];
}

/** Cuentas que pueden pagar con la tarjeta de prueba: las demás no ven el pago con tarjeta. */
function CuentasDePrueba({ elegidas, onChange }: { elegidas: string[]; onChange: (ids: string[]) => void }) {
  const q = useQuery({ queryKey: ['workspaces'], queryFn: () => api.get<{ workspaces: Workspace[] }>('/workspaces'), staleTime: 30_000 });
  return (
    <Field
      group
      label="Cuentas de prueba"
      hint="La clave es de pruebas: el pago con tarjeta solo aparece en las cuentas marcadas. Una factura pagada en ellas activa los servicios sin cobrar dinero."
    >
      <div className="max-h-44 overflow-y-auto rounded-lg border border-line px-3 py-1.5">
        {q.isError && <p className="py-1 text-xs text-sub">No se han podido cargar las cuentas.</p>}
        {q.data?.workspaces.map((w) => (
          <label key={w.id} className="flex cursor-pointer items-center gap-2.5 py-1 text-sm text-txt max-sm:min-h-10">
            <input
              type="checkbox"
              className="h-[15px] w-[15px] shrink-0 accent-acc max-sm:h-4 max-sm:w-4"
              checked={elegidas.includes(w.id)}
              onChange={(e) => onChange(e.target.checked ? [...elegidas, w.id] : elegidas.filter((id) => id !== w.id))}
            />
            <span className="min-w-0 truncate">{w.name}</span>
          </label>
        ))}
      </div>
    </Field>
  );
}

/** Stripe, para cobrar con tarjeta mediante un enlace de pago. Es opcional. */
export function AjustesStripe({ q }: { q: Consulta }) {
  const s = q.data?.stripe;
  const { d, set, sucio, descartar } = useBorrador<BorradorStripe>(
    s ? { secreta: '', webhook: '', publicable: s.publishableKey, cuentasPrueba: s.testAccounts ?? [] } : undefined,
  );
  const guardar = useGuardarPerfil('Claves de Stripe guardadas');
  const [guardado, destello] = useFlash();
  const urlWebhook = `${window.location.origin}/api/webhooks/stripe`;

  return (
    <Seccion
      id="stripe"
      titulo="Cobro con tarjeta"
      descripcion="Opcional. Con Stripe conectado, cada factura puede cobrarse con tarjeta mediante un enlace de pago y se marca como cobrada al completarse. La transferencia va a la cuenta de «Cobro por transferencia»."
      estado={
        s
          ? s.hasSecretKey && s.hasWebhookSecret
            ? s.secretKeyMode === 'test'
              ? { tone: 'warn', label: 'Conectado en modo de pruebas' }
              : { tone: 'ok', label: 'Conectado' }
            : s.hasSecretKey
              ? { tone: 'warn', label: 'Falta el secreto del webhook' }
              : { tone: 'neutral', label: 'Sin conectar' }
          : null
      }
    >
      <Carga listo={!!d && !!s} consulta={q} alto="h-48">
        {d && s && (
          <>
            <Cuerpo>
              <div className="rounded-lg border border-line bg-surface2/50 px-3 py-2.5">
                <p className="text-xs leading-5 text-sub">Da de alta este webhook en Stripe y copia aquí su secreto de firma: sin él, los pagos no se registran automáticamente.</p>
                <div className="mt-1.5 flex items-center gap-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-xs text-txt">{urlWebhook}</code>
                  <CopyButton value={urlWebhook} title="Copiar la dirección del webhook" />
                </div>
              </div>
              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field label="Clave secreta (sk_…)" hint={s.hasSecretKey ? `Ya configurada${MODO_CLAVE[s.secretKeyMode ?? 'unknown']}. Si se deja vacío, no cambia.` : 'Necesaria para crear enlaces de pago.'}>
                  <input
                    className="input font-mono"
                    type="password"
                    autoComplete="off"
                    value={d.secreta}
                    onChange={(e) => set({ secreta: e.target.value })}
                    placeholder={s.hasSecretKey ? '•••••••• configurada' : 'sk_live_…'}
                  />
                </Field>
                <Field label="Secreto del webhook (whsec_…)" hint={s.hasWebhookSecret ? 'Ya configurado. Si se deja vacío, no cambia.' : 'Verifica que las notificaciones de pago proceden de Stripe.'}>
                  <input
                    className="input font-mono"
                    type="password"
                    autoComplete="off"
                    value={d.webhook}
                    onChange={(e) => set({ webhook: e.target.value })}
                    placeholder={s.hasWebhookSecret ? '•••••••• configurado' : 'whsec_…'}
                  />
                </Field>
              </div>
              <Field label="Clave publicable (pk_…)">
                <input className="input font-mono" value={d.publicable} onChange={(e) => set({ publicable: e.target.value })} placeholder="pk_live_…" spellCheck={false} />
              </Field>
              {s.secretKeyMode === 'test' && <CuentasDePrueba elegidas={d.cuentasPrueba} onChange={(cuentasPrueba) => set({ cuentasPrueba })} />}
            </Cuerpo>
            <PieGuardar
              sucio={sucio}
              guardando={guardar.isPending}
              guardado={guardado}
              onGuardar={() => {
                const cuerpo: Record<string, unknown> = { stripePublishableKey: d.publicable.trim() };
                if (s.secretKeyMode === 'test') cuerpo.stripeTestAccounts = d.cuentasPrueba;
                // Las claves secretas solo viajan si se han escrito: vacías no borran las guardadas.
                if (d.secreta.trim()) cuerpo.stripeSecretKey = d.secreta.trim();
                if (d.webhook.trim()) cuerpo.stripeWebhookSecret = d.webhook.trim();
                guardar.mutate(cuerpo, {
                  onSuccess: () => {
                    set({ secreta: '', webhook: '' });
                    destello();
                  },
                });
              }}
              onDescartar={descartar}
              nota="Las claves secretas se guardan en el servidor y no se vuelven a mostrar."
            />
          </>
        )}
      </Carga>
    </Seccion>
  );
}
