import { useEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { api } from '../../api';
import { cx } from '../../utils';
import { guardarTexto, leerTexto, subirArchivos, subirZip } from '../../webEstatica';
import { crearGestor, type Fuente, type Gestor, type Opciones } from './gestor';

interface Sitio {
  files: { path: string; size: number; mtime: number }[];
  dirs: string[];
  index: string | null;
  protected: string[];
}

/** Las rutas del panel, vistas como las usa el gestor. */
export function fuenteDelPanel(serviceId: string): Fuente {
  const base = `/services/${serviceId}/site`;
  const par = async (accion: 'move' | 'copy', items: { from: string; to: string }[], overwrite: boolean) => {
    for (const { from, to } of items) await api.post(`${base}/${accion}`, { from, to, overwrite });
  };
  return {
    async listar() {
      const s = await api.get<Sitio>(base);
      return {
        carpetas: s.dirs,
        archivos: s.files.map((f) => ({ ruta: f.path, bytes: f.size, fecha: f.mtime })),
        protegidos: s.protected,
        inicio: s.index,
      };
    },
    leer: (ruta) => leerTexto(serviceId, ruta),
    guardar: (ruta, texto) => guardarTexto(serviceId, ruta, texto),
    crearCarpeta: async (path) => void (await api.post(`${base}/mkdir`, { path })),
    mover: (items, sobrescribir) => par('move', items, sobrescribir),
    copiar: (items, sobrescribir) => par('copy', items, sobrescribir),
    async eliminar(rutas) {
      for (let i = 0; i < rutas.length; i += 500) await api.post(`${base}/delete`, { paths: rutas.slice(i, i + 500) });
    },
    async subir(archivos, progreso) {
      const res = await subirArchivos(
        serviceId,
        archivos.map((a) => ({ file: a.archivo, path: a.ruta })),
        (p) => progreso(p.hechos),
      );
      return { fallos: res.fallos.map((f) => ({ ruta: f.path, motivo: f.error })) };
    },
    async extraer(_carpeta, zip, sustituir) {
      await subirZip(serviceId, zip, sustituir);
    },
    puedeSustituir: true,
    // El panel solo extrae en la carpeta principal.
    puedeExtraer: (carpeta) => carpeta === '',
    urlImagen: (ruta) => `/api${base}/file?path=${encodeURIComponent(ruta)}`,
    urlDescarga(rutas, desde, esCarpeta) {
      if (rutas.length === 1 && !esCarpeta) return `/api${base}/file?path=${encodeURIComponent(rutas[0])}`;
      const q = new URLSearchParams(rutas.map((r) => ['path', r]));
      q.set('base', desde);
      return `/api${base}/download?${q}`;
    },
  };
}

/**
 * El gestor de archivos (árbol, lista y acciones) dentro del panel. `version`
 * cambia cuando la web cambia por otra vía (una publicación, un ZIP): vuelve a
 * leer sin perder la carpeta abierta.
 */
export default function GestorArchivos({
  serviceId,
  version,
  soloLectura,
  maxArchivo,
  onCambio,
  raiz,
  className,
}: {
  serviceId: string;
  version?: string | number;
  soloLectura?: string | null;
  maxArchivo?: number;
  onCambio?: (subida: boolean) => void;
  raiz?: string;
  className?: string;
}) {
  const donde = useRef<HTMLDivElement>(null);
  const gestor = useRef<Gestor | null>(null);
  const cambio = useRef(onCambio);
  cambio.current = onCambio;

  useEffect(() => {
    const opciones: Opciones = { raiz: raiz ?? 'Web', soloLectura: soloLectura ?? null, maxArchivo, alCambiar: (subida) => cambio.current?.(subida) };
    gestor.current = crearGestor(donde.current!, fuenteDelPanel(serviceId), opciones);
    return () => {
      gestor.current?.destruir();
      gestor.current = null;
    };
    // Lo demás se actualiza sin volver a crear el gestor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serviceId]);

  useEffect(() => {
    gestor.current?.opciones({ soloLectura: soloLectura ?? null, maxArchivo });
  }, [soloLectura, maxArchivo]);

  const anterior = useRef(version);
  useEffect(() => {
    if (anterior.current === version) return;
    anterior.current = version;
    void gestor.current?.refrescar();
  }, [version]);

  // En un cajón estrecho no cabe el árbol: se amplía a toda la pantalla. La
  // capa superior del navegador no se ve afectada por las transformaciones del cajón.
  const marco = useRef<HTMLDivElement>(null);
  const [ampliado, setAmpliado] = useState(false);
  useEffect(() => {
    const m = marco.current!;
    if (!ampliado) return;
    m.setAttribute('popover', 'manual');
    m.showPopover?.();
    return () => m.removeAttribute('popover');
  }, [ampliado]);

  return (
    <div ref={marco} className={cx('ga-panel-skyway', ampliado && 'ga-ampliado', className)}>
      <button type="button" className="ga-ampliar" onClick={() => setAmpliado(!ampliado)}>
        {ampliado ? <Minimize2 size={13} aria-hidden /> : <Maximize2 size={13} aria-hidden />}
        {ampliado ? 'Reducir' : 'Pantalla completa'}
      </button>
      <div ref={donde} />
    </div>
  );
}
