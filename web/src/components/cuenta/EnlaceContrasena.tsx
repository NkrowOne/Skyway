import { useMutation, useQuery } from '@tanstack/react-query';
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
      return 'Falta la dirección pública del panel. Indícala en Área de clientes → Conexión con la web pública para poder enviar enlaces.';
  }
  if (err.status === 429) return 'Se han enviado demasiados enlaces a este usuario. Espera una hora antes de volver a intentarlo.';
  return err.message || 'No se ha podido enviar el enlace.';
}

/**
 * «Enviar enlace de contraseña» de los usuarios de la cuenta. Un propietario no
 * puede pedirlo para otro propietario (el servidor responde 403): `puede` lo dice
 * para no ofrecer la acción.
 */
export function useEnlaceContrasena(workspaceId: string, isAdmin: boolean) {
  const toast = useToast();
  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const enviar = useMutation({
    mutationFn: (member: WorkspaceMember) => api.post<{ ok: boolean; sent: boolean }>(`/workspaces/${workspaceId}/members/${encodeURIComponent(member.id)}/password-link`),
    onSuccess: (r, member) =>
      r.sent
        ? toast(`Enlace enviado a ${member.email}`, 'ok')
        : toast(
            isAdmin
              ? 'No se ha enviado el enlace: el panel no tiene configurado el envío de correo. Configúralo en Ajustes → Correo saliente.'
              : 'No se ha enviado el enlace: el panel no tiene configurado el envío de correo. Solicítalo a la administración.',
            'err',
          ),
    onError: (err) => toast(mensajeErrorEnlace(err), 'err'),
  });
  return {
    enviar: enviar.mutate,
    enviandoA: enviar.isPending ? enviar.variables?.id : undefined,
    puede: (member: WorkspaceMember) => member.role !== 'admin' && (isAdmin || member.role !== 'owner' || me.data?.user?.id === member.id),
  };
}
