import { ApiError } from '../../api';
import { MailApiKey, MailAppPassword, MailAutoDnsResult, MailDomain, RegistroPropiedad } from '../../types';
import { Tone } from '../../utils';

/** Lo que comparten las pestañas del correo del proyecto (`MailModal.tsx`). */

/** Credencial de envío pendiente de confirmar su revocación. */
export type CredentialToRevoke = { kind: 'app'; item: MailAppPassword } | { kind: 'key'; item: MailApiKey };

/** Contraseña recién generada, pendiente de copiar o de enviar por enlace. */
export interface SecretShown {
  mailboxId: string;
  email: string;
  password: string;
  reason: 'created' | 'reset';
}

export const mailKey = (projectId: string) => ['mail', projectId];

export const DOMAIN_STATUS: Record<MailDomain['status'], { tone: Tone; label: string }> = {
  active: { tone: 'ok', label: 'Verificado' },
  pending_dns: { tone: 'warn', label: 'Pendiente de DNS' },
  error: { tone: 'err', label: 'Error' },
};

/** Respuesta del alta de un dominio de correo: `cloudflare` solo si lo pidió un administrador. */
export interface AltaDominioCorreo {
  domain: MailDomain;
  cloudflare: MailAutoDnsResult | null;
  cloudflareReason: string | null;
}

/** Lo que hay que publicar antes de añadir un dominio, si el servidor ha respondido que falta; si no, null. */
export function faltaPropiedad(err: unknown): { domain: string; record: RegistroPropiedad } | null {
  if (!(err instanceof ApiError) || !err.cuerpo || typeof err.cuerpo !== 'object') return null;
  return (err.cuerpo as { propiedad?: { domain: string; record: RegistroPropiedad } }).propiedad ?? null;
}
