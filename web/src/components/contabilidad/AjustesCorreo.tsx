import { Link } from 'react-router-dom';
import { UseQueryResult, useMutation } from '@tanstack/react-query';
import { api } from '../../api';
import { CorreoAjustes } from '../../plataforma';
import { BillingProfileResponse } from '../../types';
import { Button, Field, NumberInput, useFlash, useToast } from '../ui';
import { CLAVES, useGuardarPerfil } from './datos';
import { Carga, Cuerpo, ENLACE_TEXTO, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

interface Borrador {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  /** Contraseña nueva; vacía significa «usar la guardada». */
  pass: string;
  from: string;
  fromName: string;
}

const esCorreo = (v: string) => !v.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());

/**
 * Servidor de correo saliente (SMTP) con el que se envían las facturas, los
 * presupuestos y los enlaces de acceso. Si el panel envía por Mailway, este
 * servidor queda de respaldo: se dice arriba para que nadie lo rellene creyendo
 * que es lo que falta.
 */
export function AjustesCorreo({ q, correo }: { q: UseQueryResult<BillingProfileResponse>; correo?: CorreoAjustes }) {
  const toast = useToast();
  const s = q.data?.smtp;
  const { d, set, sucio, descartar } = useBorrador<Borrador>(
    s ? { host: s.host, port: s.port, secure: s.secure, user: s.user, pass: '', from: s.from, fromName: s.fromName } : undefined,
  );
  // Quitar el servidor puede apagar el envío automático de facturas, y cambia
  // el estado del correo que ven el resumen y los ajustes del panel.
  const guardar = useGuardarPerfil('Correo saliente guardado', [CLAVES.correo, CLAVES.automatizacion]);
  const [guardado, destello] = useFlash();
  const remitenteValido = esCorreo(d?.from ?? '');

  const probar = useMutation({
    mutationFn: () => {
      // Se prueba lo que hay en pantalla, para validar antes de guardar; la
      // contraseña vacía significa «la ya guardada», no «sin contraseña».
      const cuerpo: Record<string, unknown> = { host: d?.host, port: d?.port, secure: d?.secure, user: d?.user, from: d?.from, fromName: d?.fromName };
      if (d?.pass.trim()) cuerpo.pass = d.pass.trim();
      return api.post('/billing/smtp/test', cuerpo);
    },
    onSuccess: () => toast('Conexión con el servidor de correo correcta', 'ok'),
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const porMailway = correo?.transport === 'mailway';
  const estado = !correo
    ? null
    : porMailway
      ? correo.ready
        ? ({ tone: 'ok', label: 'Envío por Mailway' } as const)
        : ({ tone: 'warn', label: 'Mailway sin terminar' } as const)
      : correo.smtpConfigured
        ? ({ tone: 'ok', label: 'Configurado' } as const)
        : ({ tone: 'warn', label: 'Sin configurar' } as const);

  return (
    <Seccion
      id="correo"
      titulo="Correo saliente"
      descripcion="Servidor con el que se envían a los clientes las facturas, los presupuestos y los enlaces de acceso."
      estado={estado}
    >
      <Carga listo={!!d && !!s} consulta={q} alto="h-56">
        {d && s && (
          <>
            <Cuerpo>
              {correo && (
                <p className="rounded-lg border border-line bg-surface2/50 px-3 py-2.5 text-xs leading-5 text-sub">
                  {porMailway
                    ? `Ahora el correo a los clientes sale por Mailway${correo.fallbackSmtp ? ', y este servidor se usa de respaldo si Mailway falla' : ''}. `
                    : 'Ahora el correo a los clientes sale por este servidor. '}
                  El transporte se elige en{' '}
                  <Link to="/settings#correo" className={ENLACE_TEXTO}>
                    Ajustes → «Correo a clientes»
                  </Link>
                  .
                </p>
              )}
              <div className="grid gap-3.5 sm:grid-cols-[minmax(0,1fr)_120px]">
                <Field label="Servidor">
                  <input className="input" value={d.host} onChange={(e) => set({ host: e.target.value })} placeholder="smtp.proveedor.com" autoCapitalize="none" spellCheck={false} />
                </Field>
                <Field label="Puerto">
                  <NumberInput className="input tnum" inputMode="numeric" min={1} max={65535} value={d.port} emptyValue={587} onChange={(v) => set({ port: v })} />
                </Field>
              </div>
              <label className="flex items-start gap-2 text-sm text-sub">
                <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-acc" checked={d.secure} onChange={(e) => set({ secure: e.target.checked })} />
                <span>TLS directo (puerto 465). Si se desmarca, se utiliza STARTTLS cuando el servidor lo admite.</span>
              </label>
              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field label="Usuario">
                  <input className="input" value={d.user} onChange={(e) => set({ user: e.target.value })} autoComplete="off" autoCapitalize="none" spellCheck={false} />
                </Field>
                <Field label="Contraseña" hint={s.hasPassword ? 'Ya configurada. Si se deja vacío, no cambia.' : undefined}>
                  <input
                    className="input font-mono"
                    type="password"
                    autoComplete="new-password"
                    value={d.pass}
                    onChange={(e) => set({ pass: e.target.value })}
                    placeholder={s.hasPassword ? '•••••••• configurada' : ''}
                  />
                </Field>
                <Field label="Remitente" hint="Debe estar autorizado por el servidor." error={remitenteValido ? null : 'Indica una dirección de correo completa.'}>
                  <input
                    className="input"
                    type="email"
                    autoCapitalize="none"
                    value={d.from}
                    onChange={(e) => set({ from: e.target.value })}
                    placeholder="facturacion@empresa.com"
                    aria-invalid={!remitenteValido}
                  />
                </Field>
                <Field label="Nombre del remitente">
                  <input className="input" value={d.fromName} onChange={(e) => set({ fromName: e.target.value })} placeholder="Facturación" />
                </Field>
              </div>
            </Cuerpo>
            <PieGuardar
              sucio={sucio}
              guardando={guardar.isPending}
              guardado={guardado}
              invalido={!remitenteValido}
              onGuardar={() => {
                const cuerpo: Record<string, unknown> = {
                  smtpHost: d.host.trim(),
                  smtpPort: d.port,
                  smtpSecure: d.secure,
                  smtpUser: d.user.trim(),
                  smtpFrom: d.from.trim(),
                  smtpFromName: d.fromName.trim(),
                };
                if (d.pass.trim()) cuerpo.smtpPass = d.pass.trim();
                guardar.mutate(cuerpo, {
                  onSuccess: () => {
                    set({ pass: '' });
                    destello();
                  },
                });
              }}
              onDescartar={descartar}
              nota="La prueba establece la conexión y la autenticación sin enviar ningún correo."
              extra={
                <Button size="sm" variant="secondary" loading={probar.isPending} disabled={!d.host.trim()} onClick={() => probar.mutate()}>
                  Probar conexión
                </Button>
              }
            />
          </>
        )}
      </Carga>
    </Seccion>
  );
}
