import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { useSinGuardar } from '../ajustes/PaginaPestanas';
import { Button, ErrorState, Field, Skeleton, StatusBadge, Toggle, useToast } from '../ui';

interface AjustesSms {
  activo: boolean;
  usuario: string;
  remitente: string;
  exigirCodigo: boolean;
  tokenGuardado: boolean;
}

const CLAVE = ['sms-ajustes'];
const RUTA = '/sms/ajustes';

/** Código por SMS (LabsMobile) para verificar el móvil del cliente. El token solo se escribe: nunca se devuelve. */
export function VerificacionMovil() {
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<AjustesSms>(RUTA) });
  const d = q.data;
  return (
    <section id="verificacion-movil" className="card scroll-mt-20">
      <div className="border-b border-line px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold">Verificación del móvil</h2>
          {d && <StatusBadge tone={d.activo ? 'ok' : 'neutral'} label={d.activo ? 'Activada' : 'Desactivada'} />}
        </div>
        <p className="mt-0.5 text-xs leading-5 text-subtle">El cliente confirma su móvil con un código por SMS de LabsMobile. Cada SMS tiene coste.</p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se han podido cargar los ajustes de SMS" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !d ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <Formulario guardado={d} />
      )}
    </section>
  );
}

function Formulario({ guardado }: { guardado: AjustesSms }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [usuario, setUsuario] = useState(guardado.usuario);
  const [remitente, setRemitente] = useState(guardado.remitente);
  const [token, setToken] = useState('');
  const [activo, setActivo] = useState(guardado.activo);
  const [exigir, setExigir] = useState(guardado.exigirCodigo);
  const [numero, setNumero] = useState('');
  const dirty = usuario !== guardado.usuario || remitente !== guardado.remitente || activo !== guardado.activo || exigir !== guardado.exigirCodigo || !!token.trim();
  useSinGuardar(dirty);
  const onError = (err: Error) => toast(err.message, 'err');
  const guardar = useMutation({
    mutationFn: () => api.put<AjustesSms>(RUTA, { activo, exigirCodigo: exigir, usuario: usuario.trim(), remitente: remitente.trim(), token: token.trim() }),
    onSuccess: (r) => {
      queryClient.setQueryData(CLAVE, r);
      setToken('');
      toast('Ajustes de SMS guardados', 'ok');
    },
    onError,
  });
  const probar = useMutation({
    mutationFn: () => api.post('/sms/probar', { numero }),
    onSuccess: () => toast('LabsMobile ha aceptado la prueba. No se ha enviado ningún SMS.', 'ok'),
    onError,
  });
  return (
    <form
      className="flex flex-col gap-3.5 px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty) guardar.mutate();
      }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Usuario de LabsMobile" hint="El correo con el que accedes.">
          <input className="input" type="email" autoCapitalize="none" autoComplete="off" value={usuario} onChange={(e) => setUsuario(e.target.value)} />
        </Field>
        <Field label="Token de API" hint="Se guarda cifrado y no vuelve a mostrarse.">
          <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={guardado.tokenGuardado ? '•••• (escribe para reemplazar)' : ''} value={token} onChange={(e) => setToken(e.target.value)} />
        </Field>
        <Field label="Remitente" hint="Un número de teléfono real de Nubimio. Un nombre como «Nubimio» solo se entrega si está inscrito en la CNMC; todavía no se admite.">
          <input className="input" inputMode="numeric" maxLength={15} value={remitente} onChange={(e) => setRemitente(e.target.value)} />
        </Field>
      </div>
      <label className="flex items-start justify-between gap-3 rounded-lg border border-line px-3 py-2.5">
        <span className="min-w-0">
          <span className="block text-sm">Ofrecer la verificación a los clientes</span>
          <span className="block text-xs text-subtle">Envía SMS reales y descuenta saldo de LabsMobile.</span>
        </span>
        <Toggle checked={activo} onChange={setActivo} label="Ofrecer la verificación a los clientes" />
      </label>
      <label className="flex items-start justify-between gap-3 rounded-lg border border-line px-3 py-2.5">
        <span className="min-w-0">
          <span className="block text-sm">Solicitar un código en las acciones delicadas</span>
          <span className="block text-xs text-subtle">Contraseñas del correo, DNS, claves, personas, tarjeta y firma. Llega por SMS a quien tenga el móvil verificado y por correo a los demás.</span>
        </span>
        <Toggle checked={exigir} onChange={setExigir} label="Solicitar un código en las acciones delicadas" />
      </label>
      <div className="flex justify-end">
        <Button size="sm" type="submit" loading={guardar.isPending} disabled={!dirty}>
          Guardar
        </Button>
      </div>
      {guardado.tokenGuardado && guardado.usuario && (
        <div className="flex flex-col gap-2 border-t border-line pt-3 sm:flex-row sm:items-end">
          <Field label="Probar las claves con un móvil" hint="No envía ni cobra ningún SMS.">
            <input className="input" type="tel" inputMode="tel" value={numero} onChange={(e) => setNumero(e.target.value)} />
          </Field>
          <Button size="sm" type="button" variant="ghost" onClick={() => probar.mutate()} loading={probar.isPending} disabled={!numero.trim()}>
            Probar
          </Button>
        </div>
      )}
    </form>
  );
}
