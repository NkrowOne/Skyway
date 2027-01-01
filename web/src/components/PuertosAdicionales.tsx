import { Plus, X } from 'lucide-react';
import { Button, Field } from './ui';

/** Una fila del formulario: los números, como texto mientras se escriben. */
export interface FilaPuerto {
  protocol: 'tcp' | 'udp';
  port: string;
  /** Vacío: lo asigna Skyway al guardar. */
  hostPort: string;
}

/** El mismo tope que el servidor (`MAXIMO_PUERTOS_EXTRA`). */
const MAXIMO = 10;

/** Lo que se envía al guardar. Una fila en blanco no cuenta; una incompleta la rechaza el servidor. */
export function puertosParaGuardar(filas: FilaPuerto[]) {
  return filas
    .filter((f) => f.port.trim() !== '' || f.hostPort.trim() !== '')
    .map((f) => ({
      protocol: f.protocol,
      port: f.port.trim() === '' ? null : Number(f.port),
      hostPort: f.hostPort.trim() === '' ? null : Number(f.hostPort),
    }));
}

/** Puertos públicos además del principal, TCP o UDP. Sin `onChange`, solo lectura. */
export default function PuertosAdicionales({ puertos, onChange }: { puertos: FilaPuerto[]; onChange?: (puertos: FilaPuerto[]) => void }) {
  if (!onChange) {
    return (
      <p className="mt-2 text-xs text-subtle">
        Puertos adicionales{' '}
        <span className="tnum font-mono">{puertos.map((p) => `${p.hostPort}/${p.protocol}`).join(', ')}</span>, configurados por el
        administrador.
      </p>
    );
  }
  const cambiar = (i: number, cambio: Partial<FilaPuerto>) => onChange(puertos.map((p, j) => (j === i ? { ...p, ...cambio } : p)));
  const columnas = 'grid grid-cols-[5.25rem_minmax(0,1fr)_minmax(0,1fr)_1.75rem] items-center gap-2 max-sm:gap-1.5';
  return (
    <div className="mt-3">
      <Field label="Puertos adicionales" group>
      <div className="flex flex-col gap-2">
        {puertos.length > 0 && (
          <div className={`${columnas} text-xs text-subtle`} aria-hidden>
            <span>Protocolo</span>
            <span>En el servicio</span>
            <span>Público</span>
          </div>
        )}
        {puertos.map((p, i) => (
          <div key={i} className={columnas}>
            <select
              className="input !pl-2.5"
              value={p.protocol}
              onChange={(e) => cambiar(i, { protocol: e.target.value as FilaPuerto['protocol'] })}
              aria-label={`Protocolo del puerto ${i + 1}`}
            >
              <option value="udp">UDP</option>
              <option value="tcp">TCP</option>
            </select>
            <input
              className="input tnum !px-2.5"
              type="number"
              inputMode="numeric"
              min="1"
              max="65535"
              placeholder="19132"
              value={p.port}
              onChange={(e) => cambiar(i, { port: e.target.value })}
              aria-label={`Puerto ${i + 1} en el servicio`}
            />
            <input
              className="input tnum !px-2.5"
              type="number"
              inputMode="numeric"
              min="1024"
              max="65535"
              placeholder="Automático"
              value={p.hostPort}
              onChange={(e) => cambiar(i, { hostPort: e.target.value })}
              aria-label={`Puerto público ${i + 1}`}
            />
            <button
              type="button"
              onClick={() => onChange(puertos.filter((_, j) => j !== i))}
              className="press shrink-0 rounded p-0.5 text-subtle transition-colors hover:text-err max-sm:px-1 max-sm:py-2.5"
              title="Retirar"
              aria-label={`Retirar el puerto ${i + 1}`}
            >
              <X size={13} />
            </button>
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Button
            size="sm"
            variant="secondary"
            disabled={puertos.length >= MAXIMO}
            onClick={() => onChange([...puertos, { protocol: 'udp', port: '', hostPort: '' }])}
          >
            <Plus size={12} /> Añadir puerto
          </Button>
          {puertos.length > 0 && <span className="text-xs text-subtle">Ábrelos también en el cortafuegos del proveedor, con el mismo protocolo.</span>}
        </div>
      </div>
      </Field>
    </div>
  );
}
