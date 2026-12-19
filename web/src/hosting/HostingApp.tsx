import { lazy, Suspense, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { api } from '../api';
import { Marca as MarcaNubimio } from '../components/Marca';
import { Me } from '../types';
import { AvisoProvider } from './piezas';

const MisWebs = lazy(() => import('./MisWebs'));
const NuevaWeb = lazy(() => import('./NuevaWeb'));
const Web = lazy(() => import('./Web'));

/**
 * Mientras el panel sencillo está en pantalla, la página es suya: su fondo
 * (lo que asoma al rebotar el scroll) y su título en la pestaña.
 */
export function usePaginaPropia(titulo: string): void {
  useEffect(() => {
    const anterior = document.title;
    document.title = titulo;
    document.body.classList.add('mw-body');
    return () => {
      document.title = anterior;
      document.body.classList.remove('mw-body');
    };
  }, [titulo]);
}

/**
 * Firma «nubimio_ Skyway Web»: lo usan los clientes, y tiene que verse a la
 * primera que es un servicio de Nubimio. Las letras van en tinta y el nombre
 * del producto en tinta 2, como en la web de Nubimio.
 */
export function Marca({ grande }: { grande?: boolean }) {
  return <MarcaNubimio producto="Skyway Web" alto={grande ? 28 : 20} productoClassName="mw-marca-producto" />;
}

function Barra() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Ya está en caché: App lo ha pedido antes de pintar nada.
  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const user = me.data?.user;

  const salir = async () => {
    // Si el servidor no responde, la sesión local se cierra igual.
    try {
      await api.post('/auth/logout');
    } finally {
      queryClient.clear();
      navigate('/web');
    }
  };

  return (
    <header className="mw-barra">
      <Link to="/web" className="mw-marca">
        <Marca />
      </Link>
      <div className="ml-auto flex min-w-0 items-center gap-3">
        {/* El panel completo es para quien administra: a un cliente no se le enseña. */}
        {user && user.role !== 'member' && (
          <Link to="/" className="mw-enlace mw-pequeno mw-oculto-movil">
            Panel avanzado
          </Link>
        )}
        {user && <span className="mw-suave mw-pequeno hidden truncate md:inline">{user.email}</span>}
        <button type="button" className="mw-btn mw-btn-llano" onClick={salir}>
          <LogOut size={17} aria-hidden /> Cerrar sesión
        </button>
      </div>
    </header>
  );
}

/**
 * «Skyway Web»: el panel sencillo de las webs estáticas, en `/web`. Es
 * Skyway en claro y con su propio vocabulario, para quien solo quiere tener su
 * web en línea: ver sus webs, subir archivos y poco más. Usa la misma sesión y
 * la misma API que el panel principal.
 */
export default function HostingApp() {
  usePaginaPropia('Skyway Web · Nubimio');
  return (
    <div className="mw">
      <AvisoProvider>
        <Barra />
        <Suspense fallback={<div className="mw-pagina" aria-busy />}>
          <Routes>
            <Route index element={<MisWebs />} />
            <Route path="nueva" element={<NuevaWeb />} />
            <Route path=":id" element={<Web />} />
            <Route path="*" element={<Navigate to="/web" replace />} />
          </Routes>
        </Suspense>
      </AvisoProvider>
    </div>
  );
}
