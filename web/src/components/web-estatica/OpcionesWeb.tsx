import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Lock, LockOpen } from 'lucide-react';
import { api } from '../../api';
import { Service, StaticSiteOptions } from '../../types';
import { Button, Field, Toggle, useToast } from '../ui';
import { RedireccionesWeb } from './RedireccionesWeb';

/**
 * Opciones de una web estática: cómo resuelve las rutas, sus redirecciones y si pide contraseña.
 * Valen igual para una web subida a Skyway y para una publicada desde un
 * repositorio. Van dentro de la imagen de la web (son la configuración de su
 * servidor), así que se aplican en la siguiente publicación.
 */
export default function OpcionesWeb({
  service,
  onSaved,
}: {
  service: Service;
  /** Se ha guardado un cambio: hay que volver a publicar para aplicarlo. */
  onSaved: () => void;
}) {
  const toast = useToast();
  const opciones: StaticSiteOptions = service.config.staticSite ?? {};
  const protegida = !!opciones.auth;
  const [editandoClave, setEditandoClave] = useState(false);
  const [usuario, setUsuario] = useState(opciones.auth?.user ?? '');
  const [clave, setClave] = useState('');

  const guardar = useMutation({
    mutationFn: (staticSite: Record<string, unknown>) =>
      api.patch<{ service: Service; needsRedeploy: boolean }>(`/services/${service.id}`, { config: { staticSite } }),
    onSuccess: (data) => {
      if (data.needsRedeploy) toast('Opciones guardadas. Publica la web para aplicarlas.', 'ok');
      setEditandoClave(false);
      setClave('');
      onSaved();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const enviarClave = (e: React.FormEvent) => {
    e.preventDefault();
    guardar.mutate({ auth: { user: usuario.trim(), ...(clave ? { password: clave } : {}) } });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-txt">Direcciones sin extensión</p>
          <p className="mt-0.5 text-xs text-sub">
            <span className="font-mono">/contacto</span> muestra <span className="font-mono">contacto.html</span>.
          </p>
        </div>
        <Toggle
          label="Direcciones sin extensión"
          checked={opciones.cleanUrls !== false}
          disabled={guardar.isPending}
          onChange={(v) => guardar.mutate({ cleanUrls: v })}
        />
      </div>

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-txt">Aplicación de una sola página</p>
          <p className="mt-0.5 text-xs text-sub">Para webs hechas con React, Vue o Angular.</p>
        </div>
        <Toggle
          label="Aplicación de una sola página"
          checked={opciones.spa === true}
          disabled={guardar.isPending}
          onChange={(v) => guardar.mutate({ spa: v })}
        />
      </div>

      <RedireccionesWeb
        nombre={service.name}
        lista={opciones.redirecciones ?? []}
        guardando={guardar.isPending}
        onGuardar={(redirecciones, alTerminar) => guardar.mutate({ redirecciones }, { onSuccess: alTerminar })}
      />

      <div className="rounded-xl border border-line bg-bg px-3.5 py-3">
        <div className="flex items-start gap-3">
          <span className={`mt-0.5 shrink-0 ${protegida ? 'text-ok' : 'text-subtle'}`}>
            {protegida ? <Lock size={15} aria-hidden /> : <LockOpen size={15} aria-hidden />}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-txt">Protección con contraseña</p>
            <p className="mt-0.5 text-xs text-sub">
              {protegida ? `Usuario: ${opciones.auth!.user}` : 'Solicita usuario y contraseña para ver la web.'}
            </p>
          </div>
          {!editandoClave && (
            <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
              <Button size="sm" variant="secondary" onClick={() => setEditandoClave(true)}>
                {protegida ? 'Cambiar' : 'Proteger'}
              </Button>
              {protegida && (
                <Button size="sm" variant="ghost" loading={guardar.isPending} onClick={() => guardar.mutate({ auth: null })}>
                  Retirar
                </Button>
              )}
            </div>
          )}
        </div>
        {editandoClave && (
          <form onSubmit={enviarClave} className="mt-3 flex flex-col gap-3 border-t border-line pt-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Usuario">
                <input
                  className="input"
                  value={usuario}
                  onChange={(e) => setUsuario(e.target.value)}
                  placeholder="cliente"
                  required
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoComplete="off"
                />
              </Field>
              <Field label="Contraseña" hint={protegida ? 'Vacío: se conserva la actual' : 'Mínimo 8 caracteres'}>
                <input
                  className="input"
                  type="password"
                  value={clave}
                  onChange={(e) => setClave(e.target.value)}
                  required={!protegida}
                  minLength={8}
                  autoComplete="new-password"
                />
              </Field>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setEditandoClave(false);
                  setClave('');
                  setUsuario(opciones.auth?.user ?? '');
                }}
              >
                Cancelar
              </Button>
              <Button type="submit" size="sm" loading={guardar.isPending} disabled={!usuario.trim()}>
                Guardar
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
