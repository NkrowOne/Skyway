import { lazy, Suspense, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { api } from '../api';
import { BrandMark } from '../components/Layout';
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

/** Logotipo y nombre: es Skyway, en su versión para webs. */
export function Marca({ grande }: { grande?: boolean }) {
  return (
    <>
      {grande ? <BrandMark size={44} iconSize={21} radius={12} /> : <BrandMark size={30} iconSize={15} radius={8} />}
      <span>Skyway</span>
      <span className="mw-marca-web">Web</span>
    </>
  );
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
      navigate('/webs');
    }
  };

  return (
    <header className="mw-barra">
      <Link to="/webs" className="mw-marca">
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
          <LogOut size={17} aria-hidden /> Salir
        </button>
      </div>
    </header>
  );
}

/**
 * «Skyway Web»: el panel sencillo de las webs estáticas, en `/webs`. Es
 * Skyway en claro y con su propio vocabulario, para quien solo quiere tener su
 * web en línea: ver sus webs, subir archivos y poco más. Usa la misma sesión y
 * la misma API que el panel principal.
 */
export default function HostingApp() {
  usePaginaPropia('Skyway Web');
  return (
    <div className="mw">
      <AvisoProvider>
        <Barra />
        <Suspense fallback={<div className="mw-pagina" aria-busy />}>
          <Routes>
            <Route index element={<MisWebs />} />
            <Route path="nueva" element={<NuevaWeb />} />
            <Route path=":id" element={<Web />} />
            <Route path="*" element={<Navigate to="/webs" replace />} />
          </Routes>
        </Suspense>
      </AvisoProvider>
    </div>
  );
}
