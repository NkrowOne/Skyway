import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Copy,
  Download,
  Globe,
  History,
  Loader2,
  Lock,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import { dominioPrincipal } from '../dominios';
import { useRootDomain } from '../hooks';
import { Deployment, Runtime, Service, SiteState, WebsiteEntry } from '../types';
import { cx } from '../utils';
import {
  esWebSubida,
} from '../webEstatica';
import GestorArchivos from '../components/archivos/GestorArchivos';
import { estadoDeWeb, fechaAmable, slugDe, urlDe } from './estado';
import { Boton, Estado, useAviso, Ventana } from './piezas';

interface Detalle {
  service: Service;
  runtime: Runtime;
  latestDeployment: Deployment | null;
}

type Seccion = 'direccion' | 'clave' | 'versiones' | 'eliminar';

function Plegable({
  icono,
  titulo,
  resumen,
  abierta,
  onCambia,
  children,
}: {
  icono: React.ReactNode;
  titulo: string;
  resumen: string;
  abierta: boolean;
  onCambia: (abierta: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <details
      className="mw-plegable"
      open={abierta}
      onToggle={(e) => {
        // El navegador ya ha cambiado `open`: solo se anota si difiere de lo que hay.
        if (e.currentTarget.open !== abierta) onCambia(e.currentTarget.open);
      }}
    >
      <summary>
        <span className="mw-fila-icono" aria-hidden>
          {icono}
        </span>
        <span className="min-w-0">
          <span className="block font-bold">{titulo}</span>
          <span className="mw-suave mw-pequeno block truncate">{resumen}</span>
        </span>
        <ChevronRight size={20} className="mw-flecha" aria-hidden />
      </summary>
      <div className="mw-plegable-cuerpo">{abierta && children}</div>
    </details>
  );
}

/**
 * Una web: su ventana (dirección y estado), sus archivos y cuatro ajustes.
 * No hay «publicar» que recordar: cada cambio se publica solo. El botón solo
 * aparece si algo quedó sin publicar.
 */
export default function Web() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const avisar = useAviso();
  const rootDomain = useRootDomain();
  const [seccion, setSeccion] = useState<Seccion | null>(null);
  const [dominioNuevo, setDominioNuevo] = useState('');
  const [usuario, setUsuario] = useState('');
  const [clave, setClave] = useState('');
  const [confirmacion, setConfirmacion] = useState('');
  const [eliminando, setEliminando] = useState(false);
  const ajustes = useRef<HTMLDivElement>(null);

  const detalle = useQuery({
    queryKey: ['service', id],
    queryFn: () => api.get<Detalle>(`/services/${id}`),
    // Mientras se publica se mira a menudo; después, de vez en cuando.
    refetchInterval: (q) => {
      const s = q.state.data?.latestDeployment?.status;
      return s === 'queued' || s === 'building' || s === 'deploying' ? 3000 : 10_000;
    },
    retry: false,
  });
  const service = detalle.data?.service;
  const esWeb = !!service && esWebSubida(service);
  const ultimo = detalle.data?.latestDeployment ?? null;

  const sitio = useQuery({
    queryKey: ['site', id],
    queryFn: () => api.get<SiteState>(`/services/${id}/site`),
    enabled: esWeb,
    refetchInterval: (q) => (q.state.data?.scheduled ? 4000 : false),
  });
  const site = sitio.data;

  // Para la IP del servidor (dominio propio) y si las direcciones van con https.
  const general = useQuery({
    queryKey: ['websites'],
    queryFn: () => api.get<{ sites: WebsiteEntry[]; tls: boolean; serverIp: string | null }>('/websites'),
    staleTime: 30_000,
  });
  const tls = general.data?.tls ?? true;

  const versiones = useQuery({
    queryKey: ['mw-versiones', id, ultimo?.id ?? ''],
    queryFn: () => api.get<{ deployments: (Deployment & { imageAvailable?: boolean })[] }>(`/services/${id}/deployments`),
    enabled: esWeb && seccion === 'versiones',
  });

  const refrescar = () => {
    void queryClient.invalidateQueries({ queryKey: ['service', id] });
    void queryClient.invalidateQueries({ queryKey: ['site', id] });
    void queryClient.invalidateQueries({ queryKey: ['websites'] });
  };

  // Al terminar una publicación cambia lo que está en línea: se vuelve a leer.
  const estadoUltimo = ultimo?.status ?? null;
  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: ['site', id] });
  }, [estadoUltimo, id, queryClient]);

  const publicar = useMutation({
    mutationFn: () => api.post(`/services/${id}/site/publish`),
    onSuccess: refrescar,
    onError: (err: Error) => avisar(err.message, 'mal'),
  });

  /*
   * Publicación automática: tras un cambio se espera un momento, por si llegan
   * más (borrar tres archivos seguidos es una publicación, no tres). Si se
   * sale de la página con una pendiente, se lanza al salir.
   */
  const temporizador = useRef<ReturnType<typeof setTimeout> | null>(null);
  const publicarPronto = () => {
    if (temporizador.current) clearTimeout(temporizador.current);
    temporizador.current = setTimeout(() => {
      temporizador.current = null;
      publicar.mutate();
    }, 1500);
    void queryClient.invalidateQueries({ queryKey: ['site', id] });
  };
  useEffect(
    () => () => {
      if (!temporizador.current) return;
      clearTimeout(temporizador.current);
      void api.post(`/services/${id}/site/publish`).catch(() => undefined);
    },
    [id],
  );

  if (detalle.isLoading || (esWeb && sitio.isLoading)) {
    return (
      <main className="mw-pagina mw-estrecha" aria-busy>
        <div className="mw-esqueleto" style={{ height: 190 }} />
        <div className="mw-esqueleto mt-6" style={{ height: 90 }} />
        <div className="mw-esqueleto mt-6" style={{ height: 220 }} />
      </main>
    );
  }
  if (!service || !esWeb || !site || !detalle.data) {
    return (
      <main className="mw-pagina mw-estrecha">
        <div className="mw-tarjeta mw-vacio">
          <h1 className="mw-h2">No se ha encontrado esta web</h1>
          <Link to="/web" className="mw-btn">
            <ArrowLeft size={18} aria-hidden /> Mis webs
          </Link>
        </div>
      </main>
    );
  }

  const dominios = service.config.domains ?? [];
  const dominio = dominioPrincipal(dominios, rootDomain);
  const vacia = site.files.length === 0;
  const { estado, aviso } = estadoDeWeb({
    state: detalle.data.runtime.state,
    ultimo: publicar.isPending ? 'queued' : ultimo?.status,
    publicada: site.published,
    pendiente: site.pending && !vacia,
    programada: site.scheduled,
    stoppedAt: service.stopped_at,
    exitCode: detalle.data.runtime.exitCode,
  });
  const proteccion = service.config.staticSite?.auth ?? null;
  const sugerido = rootDomain ? `${slugDe(service.name) || 'web'}.${rootDomain}` : null;

  const abrirSeccion = (s: Seccion) => {
    setSeccion(s);
    requestAnimationFrame(() => ajustes.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  };

  /** Guarda un ajuste del servicio y vuelve a publicar, que es cuando se aplica. */
  const ajustar = async (config: Record<string, unknown>, hecho: string, extra: Record<string, unknown> = {}) => {
    try {
      await api.patch(`/services/${id}`, { config, ...extra });
      avisar(hecho);
      publicar.mutate();
      return true;
    } catch (err) {
      avisar((err as Error).message, 'mal');
      return false;
    }
  };

  const ponerDominios = (nuevos: string[], hecho: string) => ajustar({ domains: nuevos }, hecho, { domainsBase: dominios });

  const eliminar = async () => {
    setEliminando(true);
    try {
      await api.del(`/services/${id}?confirm=${encodeURIComponent(service.name)}`);
      void queryClient.invalidateQueries({ queryKey: ['websites'] });
      navigate('/web');
    } catch (err) {
      avisar((err as Error).message, 'mal');
      setEliminando(false);
    }
  };

  const publicadas = (versiones.data?.deployments ?? []).filter((d) => d.status === 'success').slice(0, 6);

  return (
    <main className="mw-pagina mw-estrecha">
      <Link to="/web" className="mw-enlace inline-flex items-center gap-2">
        <ArrowLeft size={18} aria-hidden /> Mis webs
      </Link>

      <Ventana
        className="mt-5"
        direccion={dominio}
        barra={
          dominio ? (
            <>
              <button
                type="button"
                className="mw-btn mw-btn-llano mw-btn-icono mw-oculto-movil"
                aria-label="Copiar dirección"
                title="Copiar dirección"
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(urlDe(dominio, tls))
                    .then(() => avisar('Dirección copiada.'))
                    .catch(() => avisar('No se ha podido copiar.', 'mal'));
                }}
              >
                <Copy size={18} aria-hidden />
              </button>
              {/* Sin publicar no hay nada que abrir. */}
              {site.published && (
                <a href={urlDe(dominio, tls)} target="_blank" rel="noreferrer" className="mw-btn mw-btn-llano">
                  Abrir <ArrowUpRight size={17} aria-hidden />
                </a>
              )}
            </>
          ) : undefined
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="mw-h1 min-w-0 break-words">{service.name}</h1>
          <Estado estado={estado} />
        </div>

        {aviso === 'publicando' && (
          <p className="mw-aviso mw-aviso-curso" style={{ margin: 0 }} role="status">
            <Loader2 size={20} className="mw-gira shrink-0" aria-hidden /> Publicando…
          </p>
        )}
        {aviso === 'fallo' && (
          <div className="mw-aviso mw-aviso-mal flex-wrap" role="alert">
            <span className="flex-1">No se ha podido publicar.</span>
            <Boton variante="llano" cargando={publicar.isPending} onClick={() => publicar.mutate()}>
              Reintentar
            </Boton>
          </div>
        )}
        {aviso === 'cambios' && (
          <div className="mw-aviso mw-aviso-nota flex-wrap">
            <span className="flex-1">Cambios sin publicar.</span>
            <Boton variante="principal" cargando={publicar.isPending} onClick={() => publicar.mutate()}>
              Publicar
            </Boton>
          </div>
        )}
        {(aviso === 'pausa' || aviso === 'caida') && (
          <div className={cx('mw-aviso flex-wrap', aviso === 'caida' && 'mw-aviso-mal')} role={aviso === 'caida' ? 'alert' : undefined}>
            <span className="flex-1">{aviso === 'caida' ? 'La web se ha interrumpido.' : 'Web en pausa.'}</span>
            <Boton
              variante="llano"
              onClick={() => {
                void api
                  .post(`/services/${id}/start`)
                  .then(refrescar)
                  .catch((err: Error) => avisar(err.message, 'mal'));
              }}
            >
              Reanudar
            </Boton>
          </div>
        )}
        {!dominio && !vacia && (
          <div className="mw-aviso mw-aviso-nota flex-wrap">
            <span className="flex-1">Tu web no tiene dirección.</span>
            <Boton variante="llano" onClick={() => abrirSeccion('direccion')}>
              Añadir dirección
            </Boton>
          </div>
        )}
      </Ventana>

      <section className="mt-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="mw-h2">Archivos</h2>
          <a href={`/api/services/${id}/site/download`} className="mw-btn mw-btn-llano">
            <Download size={17} aria-hidden /> Descargar todo
          </a>
        </div>
        <GestorArchivos
          serviceId={id}
          raiz="Mi web"
          version={`${ultimo?.id ?? ''}`}
          soloLectura={site.blocked}
          maxArchivo={site.limits.fileBytes}
          onCambio={publicarPronto}
          className="mt-3"
        />
        {!vacia && !site.index && <p className="mw-aviso mw-aviso-nota mt-3">Falta index.html: la web no tiene página de inicio.</p>}
      </section>

      <section className="mt-8" ref={ajustes} style={{ scrollMarginTop: 16 }}>
        <h2 className="mw-h2">Ajustes</h2>
        <div className="mw-tarjeta mt-3">
          <Plegable
            icono={<Globe size={19} />}
            titulo="Dirección"
            resumen={dominio ?? 'Sin dirección'}
            abierta={seccion === 'direccion'}
            onCambia={(v) => setSeccion(v ? 'direccion' : null)}
          >
            <div className="flex flex-col gap-4">
              {dominios.map((d) => (
                <div key={d} className="flex flex-wrap items-center gap-3">
                  <span className="min-w-0 flex-1 break-all font-bold">{d}</span>
                  <Boton variante="llano" onClick={() => ponerDominios(dominios.filter((x) => x !== d), 'Dirección retirada.')}>
                    Retirar
                  </Boton>
                </div>
              ))}
              {sugerido && !dominios.includes(sugerido) && (
                <div>
                  <Boton onClick={() => ponerDominios([...dominios, sugerido], 'Dirección añadida.')}>Usar {sugerido}</Boton>
                </div>
              )}
              <form
                className="flex flex-col gap-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const nuevo = dominioNuevo.trim().toLowerCase();
                  if (!nuevo) return;
                  if (await ponerDominios([...dominios, nuevo], 'Dirección añadida.')) setDominioNuevo('');
                }}
              >
                <label className="mw-campo">
                  <span className="mw-etiqueta">Tu dominio</span>
                  <input
                    className="mw-input"
                    value={dominioNuevo}
                    onChange={(e) => setDominioNuevo(e.target.value)}
                    placeholder="www.tudominio.com"
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  {general.data?.serverIp && (
                    <span className="mw-suave mw-pequeno">Tu dominio debe apuntar a {general.data.serverIp}.</span>
                  )}
                </label>
                <div>
                  <Boton type="submit" disabled={!dominioNuevo.trim()}>
                    Añadir dominio
                  </Boton>
                </div>
              </form>
            </div>
          </Plegable>

          <Plegable
            icono={<Lock size={19} />}
            titulo="Contraseña"
            resumen={proteccion ? `Protegida. Usuario: ${proteccion.user}` : 'Web pública'}
            abierta={seccion === 'clave'}
            onCambia={(v) => {
              setSeccion(v ? 'clave' : null);
              setUsuario(proteccion?.user ?? '');
              setClave('');
            }}
          >
            <form
              className="flex flex-col gap-4"
              onSubmit={async (e) => {
                e.preventDefault();
                const auth = { user: usuario.trim(), ...(clave ? { password: clave } : {}) };
                if (await ajustar({ staticSite: { auth } }, 'Contraseña guardada.')) setClave('');
              }}
            >
              <p className="mw-suave" style={{ margin: 0 }}>
                Protege el acceso a tu web mediante usuario y contraseña.
              </p>
              <label className="mw-campo">
                <span className="mw-etiqueta">Usuario</span>
                <input
                  className="mw-input"
                  value={usuario}
                  onChange={(e) => setUsuario(e.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoComplete="off"
                  required
                />
              </label>
              <label className="mw-campo">
                <span className="mw-etiqueta">Contraseña</span>
                <input
                  className="mw-input"
                  type="password"
                  value={clave}
                  onChange={(e) => setClave(e.target.value)}
                  minLength={8}
                  required={!proteccion}
                  autoComplete="new-password"
                />
                <span className="mw-suave mw-pequeno">{proteccion ? 'Vacío: se conserva la actual.' : 'Mínimo 8 caracteres.'}</span>
              </label>
              <div className="flex flex-wrap gap-3">
                <Boton type="submit" disabled={!usuario.trim()}>
                  {proteccion ? 'Guardar' : 'Proteger web'}
                </Boton>
                {proteccion && (
                  <Boton variante="llano" onClick={() => ajustar({ staticSite: { auth: null } }, 'Contraseña retirada.')}>
                    Retirar contraseña
                  </Boton>
                )}
              </div>
            </form>
          </Plegable>

          <Plegable
            icono={<History size={19} />}
            titulo="Versiones"
            resumen="Vuelve a una versión anterior."
            abierta={seccion === 'versiones'}
            onCambia={(v) => setSeccion(v ? 'versiones' : null)}
          >
            {versiones.isLoading && <p className="mw-suave">Cargando…</p>}
            {versiones.data && publicadas.length === 0 && <p className="mw-suave">Aún no hay versiones.</p>}
            <div className="flex flex-col gap-3">
              {publicadas.map((d, i) => (
                <div key={d.id} className="flex flex-wrap items-center gap-3">
                  <span className="min-w-0 flex-1">Publicada {fechaAmable(d.created_at)}</span>
                  {i === 0 ? (
                    <span className="mw-etiqueta-inicio">Actual</span>
                  ) : (
                    d.imageAvailable !== false && (
                      <Boton
                        variante="llano"
                        onClick={() => {
                          void api
                            .post(`/deployments/${d.id}/rollback`)
                            .then(() => {
                              avisar('Restaurando la versión…');
                              refrescar();
                            })
                            .catch((err: Error) => avisar(err.message, 'mal'));
                        }}
                      >
                        Restaurar
                      </Boton>
                    )
                  )}
                </div>
              ))}
            </div>
          </Plegable>

          <Plegable
            icono={<Trash2 size={19} />}
            titulo="Eliminar web"
            resumen="Elimina la web y sus archivos."
            abierta={seccion === 'eliminar'}
            onCambia={(v) => {
              setSeccion(v ? 'eliminar' : null);
              setConfirmacion('');
            }}
          >
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void eliminar();
              }}
            >
              <label className="mw-campo">
                <span className="mw-etiqueta">Escribe «{service.name}» para confirmar</span>
                <input className="mw-input" value={confirmacion} onChange={(e) => setConfirmacion(e.target.value)} autoComplete="off" />
              </label>
              <div>
                <Boton type="submit" variante="peligro" cargando={eliminando} disabled={confirmacion.trim() !== service.name}>
                  Eliminar web
                </Boton>
              </div>
            </form>
          </Plegable>
        </div>
      </section>
    </main>
  );
}
