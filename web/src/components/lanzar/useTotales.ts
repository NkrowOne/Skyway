import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { QuotePreviewResponse, parseDecimal } from '../../negocio';
import { LineaTotales } from '../../lanzamiento';

/**
 * Totales calculados por el servidor (`/quotes/preview`), con una espera corta
 * para no pedirlos a cada tecla. Es el mismo cálculo que el editor de
 * presupuestos y que las facturas: el navegador no suma importes.
 */
export function useTotales(lines: LineaTotales[], discountPct: string, depositPct: string) {
  const [preview, setPreview] = useState<QuotePreviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [calculando, setCalculando] = useState(false);
  const peticion = useRef(0);
  const firma = JSON.stringify([lines, discountPct, depositPct]);

  useEffect(() => {
    const disc = parseDecimal(discountPct || '0');
    const dep = parseDecimal(depositPct || '100');
    if (disc == null || dep == null || disc > 100 || dep > 100) return;
    const n = ++peticion.current;
    if (lines.length === 0) {
      setPreview(null);
      setError(null);
      setCalculando(false);
      return;
    }
    setCalculando(true);
    const t = window.setTimeout(() => {
      api
        .post<QuotePreviewResponse>('/quotes/preview', { lines, discountPct: disc, depositPct: dep })
        .then((r) => {
          if (n !== peticion.current) return;
          setPreview(r);
          setError(null);
        })
        .catch((e: Error) => {
          if (n !== peticion.current) return;
          setError(e.message);
        })
        .finally(() => {
          if (n === peticion.current) setCalculando(false);
        });
    }, 300);
    return () => window.clearTimeout(t);
    // La firma resume líneas, descuento y anticipo: es lo único que cambia los totales.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firma]);

  return { preview, error, calculando };
}
