import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { AlertTriangle, Globe, Plus } from 'lucide-react';
import { api, ApiError } from '../../api';
import { MailDomain, MailDomainPrecheck, RegistroPropiedad } from '../../types';
import { avisoDnsCorreo } from '../DnsAutoResult';
import { Button, CopyButton, EmptyState, Modal, useToast } from '../ui';
import { AltaDominioCorreo, faltaPropiedad } from './comun';
import { DomainCard } from './FichaDominio';

/** Pestaña «Dominios» del correo: alta, propiedad y lista. Cada dominio, en `FichaDominio.tsx`. */

/** Lo que se escribe si el proveedor añade el dominio: con más niveles depende de dónde corte, y se dice sin concretar. */
function parteDelNombre(registro: RegistroPropiedad): string {
  return registro.name.split('.').length === 3 ? '«_mailway»' : 'la primera parte';
}

export function DomainsTab({
  projectId,
  blocked,
  canManage,
  isAdmin,
  domains,
  suggestedDomains,
  cloudflare,
  onInvalidate,
  onCloudflare,
  webmailPropio,
}: {
  projectId: string;
  blocked: boolean;
  canManage: boolean;
  isAdmin: boolean;
  domains: MailDomain[];
  suggestedDomains: string[];
  cloudflare: boolean;
  onInvalidate: () => void;
  onCloudflare: (d: MailDomain) => void;
  /** «Webmail propio», si el Mailway conectado tiene el webmail automático. */
  webmailPropio: React.ReactNode;
}) {
  const toast = useToast();
  const [domain, setDomain] = useState('');
  // Dominio que recibe hoy el correo en otro proveedor: se pide confirmación antes de añadirlo.
  const [confirmar, setConfirmar] = useState<MailDomainPrecheck | null>(null);
  const [dnsAhora, setDnsAhora] = useState(false);
  // Falta demostrar que el dominio es del cliente: no se ha creado nada. `aviso`, el resultado de haberlo comprobado ya.
  const [prueba, setPrueba] = useState<{ domain: string; record: RegistroPropiedad; aviso: string | null } | null>(null);

  const add = useMutation({
    mutationFn: (v: { domain: string; autoDns?: boolean }) => api.post<AltaDominioCorreo>(`/projects/${projectId}/mail/domains`, v),
    onSuccess: (res) => {
      setDomain('');
      setConfirmar(null);
      setPrueba(null);
      onInvalidate();
      // Con el DNS automático (administrador con Cloudflare en Mailway), el segundo aviso dice qué se ha hecho.
      const aviso = avisoDnsCorreo(res.domain.domain, res.cloudflare, res.cloudflareReason);
      toast(
        aviso && res.cloudflare
          ? `Dominio ${res.domain.domain} añadido.`
          : `Dominio ${res.domain.domain} añadido. Crea sus registros DNS para verificarlo.`,
        'ok',
      );
      if (aviso) toast(aviso.message, aviso.kind);
    },
    onError: (err: Error) => {
      const falta = faltaPropiedad(err);
      if (!falta) return toast(err.message, 'err');
      setConfirmar(null);
      const sinRespuesta = (err as ApiError).code === 'domain_ownership_unchecked';
      setPrueba((previa) => ({
        ...falta,
        aviso: sinRespuesta
          ? 'No se ha podido consultar el DNS del dominio. Vuelve a intentarlo en unos minutos.'
          : previa?.domain === falta.domain
            ? 'Todavía no se encuentra el registro. Comprueba el nombre y el valor. Si acabas de añadirlo, puede tardar unos minutos o, en algunos proveedores, varias horas.'
            : null,
      }));
    },
  });

  /*
   * Antes de añadirlo se mira dónde recibe hoy el correo. Añadirlo no mueve el
   * MX, pero si recibe en otro proveedor hay que saber qué pasa mientras tanto
   * (lo que se envía a ese dominio desde aquí, el DNS automático), y un clic
   * en una sugerencia no debe bastar para eso.
   */
  const comprobar = useMutation({
    mutationFn: (value: string) =>
      api.get<MailDomainPrecheck>(`/projects/${projectId}/mail/domain-check?domain=${encodeURIComponent(value)}`),
    onSuccess: (res) => {
      if (res.recepcion === 'otro') {
        setDnsAhora(false);
        setConfirmar(res);
      } else {
        add.mutate({ domain: res.domain });
      }
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const pedirAlta = (value: string) => {
    if (value.trim() && !blocked) comprobar.mutate(value.trim());
  };
  const ocupado = comprobar.isPending || add.isPending;
  // Solo un Mailway posterior a la 1.2 dice `recepcionExterna` (y entrega en
  // el proveedor actual lo que se envía desde aquí a un dominio que recibe
  // fuera). Sin ningún dominio todavía no se sabe qué Mailway es.
  const mailwayEncamina = domains.some((d) => typeof d.recepcionExterna === 'boolean');

  return (
    <div className="flex flex-col gap-3">
      {prueba && (
        <Modal open onClose={() => setPrueba(null)} title="Comprobación del dominio">
          <div className="flex flex-col gap-3 text-sm text-sub">
            <p>
              Antes de añadir <span className="break-all font-mono text-txt">{prueba.domain}</span> es necesario comprobar que es tuyo.
              Añade este registro en su DNS. El correo y la web actuales seguirán funcionando igual.
            </p>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 rounded-md border border-line bg-surface px-3 py-2 text-xs">
              <dt>Tipo</dt>
              <dd className="col-span-2 font-mono text-txt">{prueba.record.type}</dd>
              <dt>Nombre</dt>
              <dd className="break-all font-mono text-txt">{prueba.record.name}</dd>
              <CopyButton value={prueba.record.name} title="Copiar nombre" className="-my-0.5" />
              <dt>Valor</dt>
              <dd className="break-all font-mono text-txt">{prueba.record.content}</dd>
              <CopyButton value={prueba.record.content} title="Copiar valor" className="-my-0.5" />
            </dl>
            <p className="text-xs leading-5">
              Los registros se añaden en el panel del proveedor donde gestionas el dominio, en «DNS» o «Zona DNS». Si el
              proveedor añade el dominio al nombre automáticamente, escribe solo {parteDelNombre(prueba.record)}. Puedes cerrar esta
              página: cuando vuelvas a introducir el dominio, aparecerá el mismo registro.
            </p>
            {prueba.aviso && (
              <p role="status" className="flex items-start gap-1.5 text-xs leading-5 text-txt">
                <AlertTriangle size={13} className="mt-1 shrink-0 text-warn" />
                {prueba.aviso}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setPrueba(null)}>
                Cancelar
              </Button>
              <Button onClick={() => add.mutate({ domain: prueba.domain })} loading={add.isPending}>
                Comprobar y añadir
              </Button>
            </div>
          </div>
        </Modal>
      )}
      {confirmar && (
        <Modal open onClose={() => setConfirmar(null)} title={`${confirmar.domain} recibe el correo en otro proveedor`}>
          <div className="flex flex-col gap-3 text-sm text-sub">
            <p>
              Su registro MX apunta actualmente a <span className="break-all font-mono text-txt">{confirmar.mx.join(', ')}</span>. Añadir el
              dominio aquí no cambia el MX: el correo sigue llegando allí hasta que hagas el cambio.
            </p>
            <ul className="list-disc space-y-1 pl-5 text-xs leading-5">
              <li>
                Para trasladar el correo, crea primero aquí los buzones y cambia el MX cuando estén listos. No importes el fichero de
                zona ni reemplaces el MX en Cloudflare antes de ese momento: el correo se repartiría entre los dos proveedores.
              </li>
              {mailwayEncamina ? (
                <>
                  <li>
                    Para usar este servidor solo para enviar (por ejemplo, desde la web), no cambies el MX. Si el dominio ya tiene un
                    SPF, complétalo con el valor que se indique en la tarjeta del dominio en lugar de sustituirlo.
                  </li>
                  <li>
                    Mientras el MX siga allí, la tarjeta del dominio indicará cómo se entrega el correo que se envíe a este dominio
                    desde este servidor (la web, otros buzones).
                  </li>
                </>
              ) : (
                <li>
                  Según la versión del servidor de correo, el correo enviado desde aquí a direcciones de este dominio (por ejemplo, el
                  formulario de contacto de la web) puede permanecer en este servidor aunque el MX siga allí: la tarjeta del dominio
                  indicará cómo se entrega. Si el dominio ya tiene un SPF, complétalo con el valor que se indique en ella en lugar de
                  sustituirlo.
                </li>
              )}
            </ul>
            {confirmar.dnsAutomatico && (
              <label className="flex items-start gap-2 rounded-lg border border-line bg-bg px-3 py-2 text-xs">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0 accent-acc"
                  checked={dnsAhora}
                  onChange={(e) => setDnsAhora(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-txt">Configurar ahora el DNS en Cloudflare.</span> Crea los registros que faltan sin
                  sustituir ninguno. Es preferible dejarlo para el traslado y revisar antes los cambios con «Configurar en Cloudflare».
                </span>
              </label>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirmar(null)}>
                Cancelar
              </Button>
              <Button onClick={() => add.mutate({ domain: confirmar.domain, autoDns: dnsAhora })} loading={add.isPending}>
                Añadir el dominio
              </Button>
            </div>
          </div>
        </Modal>
      )}
      <form
        className="flex flex-col gap-2 sm:flex-row"
        onSubmit={(e) => {
          e.preventDefault();
          pedirAlta(domain);
        }}
      >
        <input
          className="input min-w-0 font-mono text-xs max-sm:h-11 sm:flex-1"
          placeholder="tuempresa.com"
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          aria-label="Dominio de correo"
          autoCapitalize="none"
          spellCheck={false}
        />
        <Button type="submit" variant="secondary" loading={ocupado} disabled={!domain.trim() || blocked} className="max-sm:h-11">
          <Globe size={13} /> Añadir dominio
        </Button>
      </form>

      {suggestedDomains.length > 0 && !blocked && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-subtle">
          <span className="font-medium text-sub">Dominios de los servicios del proyecto:</span>
          {suggestedDomains.map((d) => (
            <button
              key={d}
              type="button"
              disabled={ocupado}
              onClick={() => pedirAlta(d)}
              title={`Añadir ${d} como dominio de correo`}
              aria-label={`Añadir ${d} como dominio de correo`}
              className="press flex items-center gap-1 rounded-md border border-acc/40 bg-acc/[.06] px-2 py-0.5 font-mono text-xs font-medium text-acc-soft transition-colors hover:border-acc hover:bg-acc/10 disabled:cursor-not-allowed disabled:opacity-45 max-sm:py-1.5"
            >
              <Plus size={12} /> {d}
            </button>
          ))}
        </div>
      )}

      {domains.length === 0 ? (
        <EmptyState
          compact
          className="rounded-lg border border-dashed border-line"
          icon={<Globe />}
          title="Todavía no hay dominios"
          description="Añade el dominio con el que se enviará y recibirá el correo, por ejemplo tuempresa.com."
        />
      ) : (
        domains.map((d) => (
          <DomainCard
            key={d.id}
            projectId={projectId}
            domain={d}
            blocked={blocked}
            canManage={canManage}
            isAdmin={isAdmin}
            cloudflare={cloudflare}
            onInvalidate={onInvalidate}
            onCloudflare={() => onCloudflare(d)}
          />
        ))
      )}

      {webmailPropio}
    </div>
  );
}
