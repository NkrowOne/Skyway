import { ShieldAlert } from 'lucide-react';
import { Button, CopyButton, Modal } from '../ui';

export interface SecretoMostrado {
  titulo: string;
  /** Frase que explica qué es y para quién. */
  descripcion: string;
  filas: { etiqueta: string; valor: string; secreto?: boolean }[];
  /** Pie opcional (caducidad de un enlace…). */
  nota?: string;
  /** Un enlace no es un secreto que se pierda: no lleva el aviso de «una sola vez». */
  unaVez?: boolean;
}

/**
 * Credencial recién creada. Se enseña una sola vez: al cerrar el modal se
 * descarta, y el servidor no la vuelve a dar.
 */
export function SecretoModal({ secreto, onClose }: { secreto: SecretoMostrado | null; onClose: () => void }) {
  return (
    <Modal open={!!secreto} onClose={onClose} title={secreto?.titulo ?? ''}>
      {secreto && (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-sub">{secreto.descripcion}</p>
          <div className="flex flex-col gap-2">
            {secreto.filas.map((f) => (
              <div key={f.etiqueta} className="rounded-lg border border-line bg-bg px-3 py-2">
                <p className="text-xs text-subtle">{f.etiqueta}</p>
                <div className="mt-0.5 flex items-center gap-2">
                  <code className="min-w-0 flex-1 select-all break-all font-mono text-sm text-txt">{f.valor}</code>
                  <CopyButton value={f.valor} title={`Copiar ${f.etiqueta.toLowerCase()}`} />
                </div>
              </div>
            ))}
          </div>
          {secreto.unaVez !== false && (
            <p className="flex items-start gap-2 rounded-lg border border-warn/25 bg-warn/[.08] px-3 py-2 text-xs leading-5 text-warn">
              <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden />
              No se volverá a mostrar. Cópiala ahora y entrégala por un canal seguro.
            </p>
          )}
          {secreto.nota && <p className="text-xs text-subtle">{secreto.nota}</p>}
          <div className="flex justify-end">
            <Button onClick={onClose}>Hecho</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
