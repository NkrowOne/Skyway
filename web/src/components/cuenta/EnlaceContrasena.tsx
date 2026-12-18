import { useMutation, useQuery } from '@tanstack/react-query';
import { MailCheck } from 'lucide-react';
import { api, ApiError } from '../../api';
import { Me, WorkspaceMember } from '../../types';
import { useToast } from '../ui';

/** Texto claro para un fallo de `POST …/members/:userId/password-link`. */
export function mensajeErrorEnlace(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : 'No se ha podido enviar el enlace.';
  switch (err.code) {
    case 'member_not_found':
      return 'El usuario ya no pertenece a esta cuenta.';
    case 'forbidden':
      return 'Solo un administrador puede enviar el enlace a otro propietario.';
    case 'panel_url_missing':
      return 'Falta la dirección pública del panel. Indícala en Ajustes → Área de clientes para poder enviar enlaces.';
  }
  if (err.status === 429) return 'Se han enviado demasiados enlaces a este usuario. Espera una hora antes de volver a intentarlo.';
  return err.message || 'No se ha podido enviar el enlace.';
}

/**
 * «Enviar enlace para crear contraseña» de un usuario de la cuenta. Un
 * propietario no puede pedirlo para otro propietario (el servidor responde
 * 403): en ese caso el botón no aparece.
 */
export function EnlaceContrasenaBoton({ workspaceId, member, isAdmin }: { workspaceId: string; member: WorkspaceMember; isAdmin: boolean }) {
  const toast = useToast();
  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const enviar = useMutation({
    mutationFn: () => api.post<{ ok: boolean; sent: boolean }>(`/workspaces/${workspaceId}/members/${encodeURIComponent(member.id)}/password-link`),
    onSuccess: (r) =>
      r.sent
        ? toast(`Enlace enviado a ${member.email}`, 'ok')
        : toast(
            isAdmin
              ? 'No se ha enviado el enlace: el panel no tiene configurado el envío de correo. Configúralo en Ajustes.'
              : 'No se ha enviado el enlace: el panel no tiene configurado el envío de correo. Solicítalo a la administración.',
            'err',
          ),
    onError: (err) => toast(mensajeErrorEnlace(err), 'err'),
  });
  if (member.role === 'admin') return null;
  if (!isAdmin && member.role === 'owner' && me.data?.user?.id !== member.id) return null;
  return (
    <button
      type="button"
      onClick={() => enviar.mutate()}
      disabled={enviar.isPending}
      className="rounded-md p-1.5 text-subtle hover:bg-surface2 hover:text-txt disabled:opacity-45 max-sm:p-2.5"
      title="Enviar enlace para crear contraseña"
      aria-label={`Enviar a ${member.email} un enlace para crear contraseña`}
    >
      <MailCheck size={14} className={enviar.isPending ? 'animate-pulse' : undefined} />
    </button>
  );
}
