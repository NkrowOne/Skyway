import { useState } from 'react';
import { CornerUpRight } from 'lucide-react';
import { Button } from '../ui';

export interface Redireccion {
  desde: string;
  hacia: string;
}

const aTexto = (lista: Redireccion[]): string => lista.map((r) => `${r.desde} -> ${r.hacia}`).join('\n');

/** Una regla por línea: «/antigua.php -> /nueva.html», o las dos columnas pegadas de una hoja de cálculo. */
function leerTexto(texto: string): { lista: Redireccion[]; error: string | null } {
  const lista: Redireccion[] = [];
  const lineas = texto.split('\n');
  for (let i = 0; i < lineas.length; i++) {
    const linea = lineas[i].trim();
    if (!linea) continue;
    const partes = linea.split(/\s*(?:->|→|\t)\s*/);
    if (partes.length !== 2 || !partes[0] || !partes[1]) return { lista: [], error: `Línea ${i + 1}: escribe la dirección antigua, «->» y la nueva.` };
    lista.push({ desde: partes[0], hacia: partes[1] });
  }
  return { lista, error: null };
}

/** El mismo CSV que va en la exportación de los datos de la cuenta. */
function descargar(nombre: string, lista: Redireccion[]) {
  const campo = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const filas = [['direccion_antigua', 'direccion_nueva', 'codigo'], ...lista.map((r) => [r.desde, r.hacia, '301'])];
  const url = URL.createObjectURL(new Blob([`\ufeff${filas.map((f) => f.map(campo).join(';')).join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `redirecciones-${nombre.normalize('NFD').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Direcciones de la web anterior y su página en la nueva. La lista se edita
 * entera, como texto: así se pega de una vez la que se prepara para cada web.
 */
export function RedireccionesWeb({ nombre, lista, guardando, onGuardar }: { nombre: string; lista: Redireccion[]; guardando: boolean; onGuardar: (l: Redireccion[], alTerminar: () => void) => void }) {
  const [texto, setTexto] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const editando = texto !== null;

  const enviar = (e: React.FormEvent) => {
    e.preventDefault();
    const r = leerTexto(texto ?? '');
    setError(r.error);
    if (!r.error) onGuardar(r.lista, () => setTexto(null));
  };

  return (
    <div className="rounded-xl border border-line bg-bg px-3.5 py-3">
      <div className="flex items-start gap-3 max-sm:flex-wrap">
        <span className="mt-0.5 shrink-0 text-subtle">
          <CornerUpRight size={15} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-txt">Redirecciones</p>
          <p className="mt-0.5 text-xs text-sub">
            {lista.length === 0
              ? 'Direcciones de la web anterior que llevan a su página en esta.'
              : `${lista.length === 1 ? '1 dirección' : `${lista.length} direcciones`} de la web anterior, con código 301.`}
          </p>
        </div>
        {!editando && (
          <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setError(null);
                setTexto(aTexto(lista));
              }}
            >
              {lista.length > 0 ? 'Editar' : 'Añadir'}
            </Button>
            {lista.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => descargar(nombre, lista)}>
                Descargar
              </Button>
            )}
          </div>
        )}
      </div>

      {!editando && lista.length > 0 && (
        <ul className="mt-3 max-h-56 overflow-y-auto border-t border-line pt-2">
          {lista.map((r) => (
            <li key={r.desde} className="grid grid-cols-1 gap-x-4 py-1 font-mono text-xs sm:grid-cols-2">
              <span className="break-all text-sub">{r.desde}</span>
              <span className="break-all text-txt">
                <span aria-hidden>→ </span>
                {r.hacia}
              </span>
            </li>
          ))}
        </ul>
      )}

      {editando && (
        <form onSubmit={enviar} className="mt-3 flex flex-col gap-3 border-t border-line pt-3">
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-sub">Una por línea: dirección antigua, «-&gt;» y dirección nueva</span>
            <textarea
              className="input h-auto min-h-[9rem] resize-y whitespace-pre py-2 font-mono text-xs leading-5"
              value={texto ?? ''}
              onChange={(e) => setTexto(e.target.value)}
              placeholder={'/contacto.php -> /contacto.html\n/inmuebles.asp?categoria=1 -> /pisos.html\n/productos/* -> /productos.html'}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoFocus
            />
          </label>
          <p className="text-xs leading-5 text-subtle">
            <span className="font-mono">/productos/*</span> cubre la carpeta entera. Una página que ya existe en la web siempre tiene prioridad.
          </p>
          {error && (
            <p role="alert" className="text-xs text-err">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setTexto(null)}>
              Cancelar
            </Button>
            <Button type="submit" size="sm" loading={guardando}>
              Guardar
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
