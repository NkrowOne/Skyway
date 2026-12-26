import { createContext, useCallback, useContext, useDeferredValue, useEffect, useId, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { cx } from '../../utils';
import { idsPestana, PageHeader, PanelVisible, Tabs } from '../ui';
import { PestanaAjustes, pestanaDe } from './pestanas';

interface Pagina {
  abierta: string;
  /** Anota la pestaña de una sección que tiene algo sin guardar; con `null`, la retira. */
  anotar: (seccion: string, pestana: string | null) => void;
}

const PaginaContexto = createContext<Pagina | null>(null);
const PanelContexto = createContext<string | null>(null);

/** Una página de ajustes en pestañas, con un `PanelPestana` por cada una. La abierta vive en la dirección. */
export function PaginaPestanas({
  titulo,
  acciones,
  pestanas,
  children,
}: {
  titulo: string;
  acciones?: React.ReactNode;
  pestanas: readonly PestanaAjustes[];
  children: React.ReactNode;
}) {
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  const abierta = pestanaDe(pestanas, new URLSearchParams(search).get('tab'), hash);
  const [sinGuardar, setSinGuardar] = useState<ReadonlyMap<string, string>>(new Map());
  const anotar = useCallback((seccion: string, pestana: string | null) => {
    setSinGuardar((antes) => {
      const ahora = new Map(antes);
      if (pestana) ahora.set(seccion, pestana);
      else ahora.delete(seccion);
      return ahora;
    });
  }, []);
  const pagina = useMemo(() => ({ abierta, anotar }), [abierta, anotar]);
  const conAlgo = new Set(sinGuardar.values());
  return (
    <PaginaContexto.Provider value={pagina}>
      <div className="mx-auto flex max-w-[55rem] flex-col px-4 py-7 sm:px-6 sm:py-10">
        <PageHeader title={titulo} actions={acciones} className="mb-5" />
        <Tabs
          enPagina
          conPanel
          tabs={pestanas.map((p) => ({ ...p, pendiente: conAlgo.has(p.key) }))}
          active={abierta}
          onChange={(key) => navigate({ search: key === pestanas[0].key ? '' : `tab=${key}` })}
          className="mb-6"
        />
        {children}
      </div>
    </PaginaContexto.Provider>
  );
}

/**
 * Las secciones de una pestaña. Se cargan al abrirla y después solo se ocultan:
 * lo que se estaba escribiendo sigue ahí al volver.
 */
export function PanelPestana({ clave, children }: { clave: string; children: React.ReactNode }) {
  const activa = useContext(PaginaContexto)?.abierta === clave;
  const [vista, setVista] = useState(activa);
  if (activa && !vista) setVista(true);
  if (!vista) return null;
  const ids = idsPestana(clave);
  return (
    <PanelContexto.Provider value={clave}>
      <PanelVisible.Provider value={activa}>
        <div id={ids.panel} role="tabpanel" aria-labelledby={ids.pestana} className={cx('flex-col gap-5', activa ? 'tab-in flex' : 'hidden')}>
          {children}
        </div>
      </PanelVisible.Provider>
    </PanelContexto.Provider>
  );
}

/**
 * Pone un punto en la pestaña mientras una de sus secciones tenga algo escrito sin guardar:
 * al abrir otra, deja de verse. Lo llama cada formulario; fuera de una página con pestañas no hace nada.
 */
export function useSinGuardar(pendiente: boolean) {
  const anotar = useContext(PaginaContexto)?.anotar;
  const pestana = useContext(PanelContexto);
  const seccion = useId();
  // Al cargar, un formulario parece cambiado hasta que copia lo guardado: el punto no debe parpadear.
  const conAlgo = useDeferredValue(pendiente);
  useEffect(() => {
    if (!conAlgo || !anotar || !pestana) return;
    anotar(seccion, pestana);
    return () => anotar(seccion, null);
  }, [conAlgo, anotar, pestana, seccion]);
}
