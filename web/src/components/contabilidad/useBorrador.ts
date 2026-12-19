import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Borrador de una sección de ajustes: copia editable de la parte de los datos
 * del servidor que esa sección guarda.
 *
 * Cada sección se guarda por separado, así que su borrador solo se vuelve a
 * sembrar cuando cambia SU parte: guardar «Datos de la empresa» no puede
 * llevarse lo que se está escribiendo en «Cobro por transferencia». Por eso la
 * comparación es por contenido (la firma) y no por referencia: tras cada
 * guardado react-query entrega un objeto nuevo aunque esta parte no haya cambiado.
 */
export function useBorrador<T extends object>(servidor: T | undefined): {
  d: T | null;
  set: (patch: Partial<T>) => void;
  sucio: boolean;
  descartar: () => void;
} {
  const firma = servidor ? JSON.stringify(servidor) : null;
  const [d, setD] = useState<T | null>(() => (firma === null ? null : (JSON.parse(firma) as T)));
  const sembrada = useRef<string | null>(firma);

  useEffect(() => {
    if (firma === null || firma === sembrada.current) return;
    sembrada.current = firma;
    setD(JSON.parse(firma) as T);
  }, [firma]);

  const set = useCallback((patch: Partial<T>) => setD((prev) => (prev ? { ...prev, ...patch } : prev)), []);
  const descartar = useCallback(() => {
    if (firma !== null) setD(JSON.parse(firma) as T);
  }, [firma]);

  const sucio = d !== null && firma !== null && JSON.stringify(d) !== firma;
  return { d, set, sucio, descartar };
}
