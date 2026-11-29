import { useRef, useState } from 'react';
import { FolderUp, UploadCloud, Upload } from 'lucide-react';
import { ArchivoParaSubir, archivosDeArrastre, archivosDeInput } from '../../webEstatica';
import { cx } from '../../utils';
import { Button, useToast } from '../ui';

/**
 * Zona para soltar la web: una carpeta, archivos sueltos o un ZIP. Los dos
 * botones hacen lo mismo que arrastrar, para quien no arrastra (móvil,
 * teclado): elegir archivos o elegir una carpeta entera.
 *
 * `compacta` es la versión de una línea que acompaña al listado de archivos;
 * la grande es la del alta, donde soltar la web es lo único que hay que hacer.
 */
export default function ZonaSubida({
  onArchivos,
  compacta,
  ocupada,
  titulo = 'Arrastra aquí la carpeta de la web, sus archivos o un ZIP',
  detalle,
}: {
  onArchivos: (archivos: ArchivoParaSubir[]) => void;
  compacta?: boolean;
  /** Hay una subida en curso: no se admite otra. */
  ocupada?: boolean;
  titulo?: string;
  detalle?: React.ReactNode;
}) {
  const toast = useToast();
  // Contador y no booleano: `dragleave` salta al pasar sobre cada hijo.
  const [sobre, setSobre] = useState(0);
  const inputArchivos = useRef<HTMLInputElement>(null);
  const inputCarpeta = useRef<HTMLInputElement>(null);

  const entregar = (archivos: ArchivoParaSubir[]) => {
    if (archivos.length === 0) {
      toast('No se ha encontrado ningún archivo para subir.', 'info');
      return;
    }
    onArchivos(archivos);
  };

  const alSoltar = async (e: React.DragEvent) => {
    e.preventDefault();
    setSobre(0);
    if (ocupada) return;
    try {
      entregar(await archivosDeArrastre(e.dataTransfer));
    } catch {
      toast('No se han podido leer los archivos arrastrados. Utiliza «Elegir archivos» o «Elegir carpeta».', 'err');
    }
  };

  const alElegir = (e: React.ChangeEvent<HTMLInputElement>) => {
    entregar(archivosDeInput(e.target.files));
    // Vaciar el campo permite volver a elegir lo mismo (el navegador no avisa si no cambia).
    e.target.value = '';
  };

  return (
    <div
      onDragEnter={(e) => {
        e.preventDefault();
        setSobre((n) => n + 1);
      }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={() => setSobre((n) => Math.max(0, n - 1))}
      onDrop={alSoltar}
      className={cx(
        'rounded-xl border border-dashed transition-colors duration-150',
        sobre > 0 && !ocupada ? 'border-acc bg-acc/[.07]' : 'border-line2 bg-bg',
        compacta ? 'flex flex-wrap items-center gap-2.5 px-3 py-2.5' : 'flex flex-col items-center gap-3 px-5 py-8 text-center',
        ocupada && 'opacity-60',
      )}
    >
      {compacta ? (
        // Con ancho mínimo: en el móvil el texto ocupa su fila y los botones bajan a la siguiente.
        <div className="flex min-w-[210px] flex-1 items-center gap-2.5">
          <UploadCloud size={16} className="shrink-0 text-acc-soft" aria-hidden />
          <div className="min-w-0">
            <p className="text-xs text-txt">{titulo}</p>
            {detalle && <p className="text-xs text-subtle">{detalle}</p>}
          </div>
        </div>
      ) : (
        <>
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-acc/[.12] text-acc-soft">
            <UploadCloud size={22} aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-txt">{titulo}</p>
            {detalle && <p className="mt-1 text-xs text-subtle">{detalle}</p>}
          </div>
        </>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button type="button" size="sm" variant="secondary" disabled={ocupada} onClick={() => inputArchivos.current?.click()}>
          <Upload size={13} /> Elegir archivos
        </Button>
        <Button type="button" size="sm" variant="secondary" disabled={ocupada} onClick={() => inputCarpeta.current?.click()}>
          <FolderUp size={13} /> Elegir carpeta
        </Button>
      </div>
      <input ref={inputArchivos} type="file" multiple className="hidden" onChange={alElegir} />
      {/* `webkitdirectory` no está en los tipos de React, pero lo admiten todos los navegadores actuales. */}
      <input ref={inputCarpeta} type="file" multiple className="hidden" onChange={alElegir} {...{ webkitdirectory: '' }} />
    </div>
  );
}
