import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { cx } from '../../utils';
import { idsPestana } from '../ui';
import { PestanaAjustes, pestanaDe } from './pestanas';

/** Pestaña abierta, que vive en la dirección, y cómo abrir otra. */
export function usePestana(pestanas: readonly PestanaAjustes[]): [string, (key: string) => void] {
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  const abierta = pestanaDe(pestanas, new URLSearchParams(search).get('tab'), hash);
  return [abierta, (key) => navigate({ search: key === pestanas[0].key ? '' : `tab=${key}` })];
}

/**
 * Las secciones de una pestaña. Se cargan al abrirla y después solo se ocultan:
 * lo que se estaba escribiendo sigue ahí al volver.
 */
export function PanelPestana({ clave, abierta, children }: { clave: string; abierta: string; children: React.ReactNode }) {
  const activa = clave === abierta;
  const [vista, setVista] = useState(activa);
  if (activa && !vista) setVista(true);
  if (!vista) return null;
  const ids = idsPestana(clave);
  return (
    <div id={ids.panel} role="tabpanel" aria-labelledby={ids.pestana} className={cx('flex-col gap-5', activa ? 'tab-in flex' : 'hidden')}>
      {children}
    </div>
  );
}
