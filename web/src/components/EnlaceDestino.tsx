import { Link } from 'react-router-dom';
import { urlDePanel } from '../cuentanubimio';

/** Adónde lleva un asunto o una alerta: una pantalla de Skyway o, si se resuelve allí, una del panel de Nubimio. */
export interface Destino {
  enlace?: string | null;
  enNubimio?: string | null;
}

export const saleASuPanel = (d: Destino): boolean => urlDePanel(d.enNubimio) !== null;

/** El enlace al destino. El panel de Nubimio se abre en otra pestaña, como desde el menú. */
export function EnlaceDestino({ destino, className, onClick, children }: { destino: Destino; className?: string; onClick?: () => void; children: React.ReactNode }) {
  const fuera = urlDePanel(destino.enNubimio);
  if (fuera)
    return (
      <a href={fuera} target="_blank" rel="noopener" className={className} onClick={onClick}>
        {children}
        <span className="sr-only"> (se abre en otra pestaña)</span>
      </a>
    );
  return (
    <Link to={destino.enlace ?? '/alerts'} className={className} onClick={onClick}>
      {children}
    </Link>
  );
}
