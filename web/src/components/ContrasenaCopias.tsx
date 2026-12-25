import { KeyRound } from 'lucide-react';
import { CopyButton } from './ui';

/** Contraseña de las copias generada en el navegador: 32 bytes aleatorios en hexadecimal, en grupos de 8. */
export function generarContrasena(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return hex.match(/.{8}/g)!.join('-');
}

/** Atributos de un campo secreto: sin autocompletar, sin corrector y sin sugerencias del gestor de contraseñas. */
export const SECRETO = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-1p-ignore': true,
  'data-lpignore': 'true',
} as const;

/** Una contraseña que solo se enseña ahora: copiarla y confirmar que está guardada fuera del servidor. */
export function ContrasenaParaGuardar({
  titulo,
  valor,
  guardada,
  onGuardada,
  children,
}: {
  titulo: string;
  valor: string;
  guardada: boolean;
  onGuardada: (si: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-warn/30 bg-warn/[.06] px-3.5 py-3 text-xs leading-5 text-sub">
      <p className="flex items-center gap-1.5 font-medium text-txt">
        <KeyRound size={13} aria-hidden className="text-warn" /> {titulo}
      </p>
      <p className="mt-1">{children}</p>
      <div className="mt-2 flex items-start gap-1 rounded-md border border-line bg-term py-1 pl-2.5 pr-1">
        <code className="min-w-0 flex-1 break-all py-0.5 font-mono text-xs leading-5 text-txt">{valor}</code>
        <CopyButton value={valor} title="Copiar contraseña" className="shrink-0" />
      </div>
      <label className="mt-2.5 flex cursor-pointer items-start gap-2 text-sub">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 shrink-0 accent-acc"
          checked={guardada}
          onChange={(e) => onGuardada(e.target.checked)}
        />
        He guardado la contraseña fuera del servidor
      </label>
    </div>
  );
}
