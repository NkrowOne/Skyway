import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Plus } from 'lucide-react';
import { api } from '../api';
import { dominioPrincipal } from '../dominios';
import { useRootDomain } from '../hooks';
import { WebsiteEntry } from '../types';
import { timeAgo } from '../utils';
import { estadoDeLista, urlDe } from './estado';
import { Estado, Ventana } from './piezas';

/** Las webs de quien ha entrado: una ventana por web. */
export default function MisWebs() {
  // La misma consulta que «Sitios web» del panel: aquí solo interesan las webs subidas.
  const sitios = useQuery({
    queryKey: ['websites'],
    queryFn: () => api.get<{ sites: WebsiteEntry[]; tls: boolean; serverIp: string | null }>('/websites'),
    refetchInterval: 8000,
  });
  const rootDomain = useRootDomain();
  const webs = (sitios.data?.sites ?? []).filter((s) => s.static === 'upload');
  const tls = sitios.data?.tls ?? true;

  return (
    <main className="mw-pagina">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="mw-h1">Mis webs</h1>
        {webs.length > 0 && (
          <Link to="/webs/nueva" className="mw-btn mw-btn-principal">
            <Plus size={19} aria-hidden /> Nueva web
          </Link>
        )}
      </div>

      {sitios.isLoading && (
        <div className="mt-7 grid gap-6 sm:grid-cols-2" aria-busy>
          <div className="mw-esqueleto" style={{ height: 210 }} />
          <div className="mw-esqueleto" style={{ height: 210 }} />
        </div>
      )}

      {sitios.isError && !sitios.data && (
        <div className="mw-aviso mw-aviso-mal mt-7" role="alert">
          <span className="flex-1">No se han podido cargar tus webs.</span>
          <button type="button" className="mw-btn mw-btn-llano" onClick={() => sitios.refetch()}>
            Reintentar
          </button>
        </div>
      )}

      {sitios.data && webs.length === 0 && (
        <div className="mw-tarjeta mw-vacio mt-7">
          {/* La ventana vacía: lo que falta es justo eso, una web dentro. */}
          <svg width="132" height="92" viewBox="0 0 132 92" fill="none" aria-hidden>
            <rect x="1" y="1" width="130" height="90" rx="12" fill="#fff" stroke="oklch(84% 0.012 255)" strokeWidth="2" />
            <path d="M1 25h130" stroke="oklch(91.5% 0.008 255)" strokeWidth="2" />
            <circle cx="15" cy="13" r="3.5" fill="oklch(84% 0.012 255)" />
            <circle cx="26" cy="13" r="3.5" fill="oklch(84% 0.012 255)" />
            <circle cx="37" cy="13" r="3.5" fill="oklch(84% 0.012 255)" />
            <rect x="50" y="8" width="68" height="10" rx="5" fill="oklch(94.5% 0.006 255)" />
            <circle cx="66" cy="58" r="15" fill="oklch(95.5% 0.025 250)" />
            <path d="M66 51v14M59 58h14" stroke="oklch(55% 0.135 250)" strokeWidth="2.5" strokeLinecap="round" />
          </svg>
          <div>
            <h2 className="mw-h2">Aún no tienes ninguna web</h2>
            <p className="mw-suave" style={{ margin: '6px 0 0' }}>
              Sube tus archivos y estará en línea en un momento.
            </p>
          </div>
          <Link to="/webs/nueva" className="mw-btn mw-btn-principal">
            <Plus size={19} aria-hidden /> Crear mi primera web
          </Link>
        </div>
      )}

      {webs.length > 0 && (
        <div className="mt-7 grid gap-6 sm:grid-cols-2">
          {webs.map((web) => {
            const dominio = dominioPrincipal(web.domains, rootDomain);
            const estado = estadoDeLista(web);
            return (
              <Ventana key={web.id} direccion={dominio} className="mw-ventana-activa">
                <h2 className="mw-ventana-nombre">
                  {/* El enlace cubre toda la ventana: se abre pulsando en cualquier parte. */}
                  <Link to={`/webs/${web.id}`} className="mw-ventana-enlace">
                    {web.name}
                  </Link>
                </h2>
                <Estado estado={estado} />
                <div className="mt-auto flex flex-wrap items-center justify-between gap-3 pt-2">
                  <span className="mw-suave mw-pequeno">
                    {web.lastDeploy ? `Actualizada ${timeAgo(web.lastDeploy.created_at)}` : 'Sin publicar todavía'}
                  </span>
                  {dominio && estado.tono === 'ok' && (
                    <a href={urlDe(dominio, tls)} target="_blank" rel="noreferrer" className="mw-btn mw-btn-llano mw-sobre">
                      Abrir <ArrowUpRight size={17} aria-hidden />
                    </a>
                  )}
                </div>
              </Ventana>
            );
          })}
        </div>
      )}
    </main>
  );
}
